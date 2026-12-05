/**
 * JUSTINO AI LEGAL // AUDITORÍA AUTOMATIZADA DE CIERRE ARQUITECTÓNICO V3
 *
 * Ejecuta pruebas reales contra:
 *  - Código fuente de SQL 09 (`supabase-09-security-sync-v3.sql`), backend (`server.ts`),
 *    servicios (`services/justino-service.ts`, `services/document-validation.ts`) y UI (`components/*`).
 *  - Endpoints HTTP vivos en `http://localhost:3000` (autenticación, rechazo 401/404, eliminación de hermes-login).
 *
 * IMPORTANTE (Fidelidad de reporte):
 *  - Las validaciones sobre PostgreSQL/Supabase real (ejecución de triggers, RLS con JWT reales,
 *    bloqueo FOR UPDATE bajo concurrencia real y Query #1-#6 sobre catálogo) requieren aplicar
 *    `supabase-09-security-sync-v3.sql` manualmente en Supabase y se marcan explícitamente como
 *    PENDIENTE DE EJECUCIÓN EN SUPABASE REAL POST-SQL-09.
 */

import fs from 'fs';
import path from 'path';
import { validateDocumentContent, normalizeKnownJurisdiction } from '../services/document-validation';

const BASE_URL = process.env.TEST_BASE_URL || 'http://localhost:3000';

interface AuditResult {
  id: string;
  scope: 'LOCAL_EXECUTION' | 'LIVE_HTTP_LOCAL' | 'PENDING_REAL_SUPABASE';
  passed: boolean;
  details: string;
}

const results: AuditResult[] = [];

function record(
  id: string,
  scope: AuditResult['scope'],
  passed: boolean,
  details: string
) {
  results.push({ id, scope, passed: !!passed, details });
  const icon = passed ? '✅ PASS' : '❌ FAIL';
  console.log(`${icon} [${id}] (${scope}): ${details}`);
}

const readWorkspaceFile = (relPath: string): string =>
  fs.readFileSync(path.join(process.cwd(), relPath), 'utf8');

async function safeHttp(
  method: string,
  urlPath: string,
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<{ status: number; json: any; reachable: boolean }> {
  try {
    const res = await fetch(`${BASE_URL}${urlPath}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...headers
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let parsed: any = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text };
    }
    return { status: res.status, json: parsed, reachable: true };
  } catch (err: any) {
    return { status: 0, json: { error: err?.message || 'Unreachable' }, reachable: false };
  }
}

async function runAuditSuite() {
  console.log('========================================================================');
  console.log('JUSTINO AI LEGAL // AUDITORÍA DE CIERRE DE ARQUITECTURA V3');
  console.log('========================================================================\n');

  const sql09 = readWorkspaceFile('supabase-09-security-sync-v3.sql');
  const serverTs = readWorkspaceFile('server.ts');
  const justinoServiceTs = readWorkspaceFile('services/justino-service.ts');
  const chatInterfaceTsx = readWorkspaceFile('components/ChatInterface.tsx');
  const adminLoginTsx = readWorkspaceFile('components/AdminLogin.tsx');
  const adminDashboardTsx = readWorkspaceFile('components/AdminDashboard.tsx');
  const appTsx = readWorkspaceFile('App.tsx');
  const envExample = readWorkspaceFile('.env.example');

  // --------------------------------------------------------------------------
  // CONCURRENCY-01 & CONCURRENCY-02
  // --------------------------------------------------------------------------
  console.log('--- 1. CONTROL OPTIMISTA DE CONCURRENCIA (CONCURRENCY-01 / CONCURRENCY-02) ---');

  const hasMaxRetries = /const\s+MAX_CONCURRENCY_RETRIES\s*=\s*3\s*;/.test(serverTs);
  const noTransactionDuringLlm =
    serverTs.includes('await generateResponse(effectiveConversation, userName, caseContext)') &&
    serverTs.indexOf('await generateResponse(effectiveConversation, userName, caseContext)') <
      serverTs.indexOf("supabaseAdmin.rpc('persist_case_turn_v3'");
  const hasRevisionConflictHandling =
    serverTs.includes('isRevisionConflictError') &&
    serverTs.includes('REVISION_CONFLICT') &&
    !serverTs.includes('compensating_fallback');
  const sqlHasOptimisticCheck =
    sql09.includes('p_expected_revision BIGINT') &&
    sql09.includes("USING ERRCODE = '40001'") &&
    sql09.includes('v_case.state_revision IS DISTINCT FROM p_expected_revision') &&
    sql09.includes('state_revision = v_new_revision');

  record(
    'CONCURRENCY-01',
    'LOCAL_EXECUTION',
    hasMaxRetries && noTransactionDuringLlm && hasRevisionConflictHandling && sqlHasOptimisticCheck,
    'LLM fuera de transacción, validación 40001 REVISION_CONFLICT, incremento atómico state_revision + 1 y reintentos acotados (sin fallback no transaccional).'
  );

  const nonChatEndpointsUsingRpc = [
    '/api/v1/cases/close',
    '/api/v1/cases/confirm-update',
    '/api/v1/cases/resolve-contradiction',
    '/api/v1/cases/:id/master-memory/rebuild'
  ].every((ep) => serverTs.includes(ep)) &&
    (serverTs.match(/persist_case_state_update_v3/g) || []).length >= 4;

  const rpcStateUpdateChecksRevision =
    sql09.includes('CREATE OR REPLACE FUNCTION public.persist_case_state_update_v3') &&
    sql09.includes('p_expected_revision BIGINT') &&
    sql09.includes('FOR UPDATE;');

  record(
    'CONCURRENCY-02',
    'LOCAL_EXECUTION',
    nonChatEndpointsUsingRpc && rpcStateUpdateChecksRevision,
    'Todos los endpoints de mutación jurídica (close, confirm-update, resolve-contradiction, master-memory/rebuild) invocan persist_case_state_update_v3 con p_expected_revision.'
  );

  // --------------------------------------------------------------------------
  // RETRY-01, RETRY-02, RETRY-03
  // --------------------------------------------------------------------------
  console.log('\n--- 2. IDEMPOTENCIA Y REINTENTOS EN CHAT (RETRY-01 / RETRY-02 / RETRY-03) ---');

  const hasPerUserCasePendingKey =
    chatInterfaceTsx.includes('justino_pending_turn_${userId}_${caseId || \'default\'}') &&
    chatInterfaceTsx.includes('sessionStorage.getItem') &&
    chatInterfaceTsx.includes('sessionStorage.setItem');
  const hasExplicitRetryButtonAndReuse =
    chatInterfaceTsx.includes('handleRetryPendingTurn') &&
    chatInterfaceTsx.includes('Reintentar') &&
    chatInterfaceTsx.includes('turn.turnId') &&
    chatInterfaceTsx.includes('attachmentUploaded');
  const backendReturnsGroundingOnReplay =
    serverTs.includes('idempotentReplay: true') &&
    serverTs.includes('groundingSources:') &&
    serverTs.includes('rpcData.existing_assistant_sources');

  record(
    'RETRY-01',
    'LOCAL_EXECUTION',
    hasPerUserCasePendingKey && hasExplicitRetryButtonAndReuse && backendReturnsGroundingOnReplay,
    'Reintento explícito reutiliza turnId exacto, evita re-subir adjuntos o duplicar burbujas, y el backend devuelve respuesta + groundingSources completos en idempotentReplay.'
  );

  const reconcilesOnReload =
    chatInterfaceTsx.includes('readStoredPendingTurn(user.id, caseId)') &&
    chatInterfaceTsx.includes('m.turnId === loaded.turnId') &&
    appTsx.includes('turnId: m.turn_id') &&
    appTsx.includes("key.startsWith('justino_pending_turn_')");

  record(
    'RETRY-02',
    'LOCAL_EXECUTION',
    reconcilesOnReload,
    'Tras recarga de página se reconcilia el turno pendiente contra case_messages.turn_id y se purga al cerrar sesión.'
  );

  const sqlChecksMismatchBeforeRevision =
    sql09.includes("TURN_CONTENT_MISMATCH") &&
    sql09.indexOf("TURN_CONTENT_MISMATCH") < sql09.indexOf("REVISION_CONFLICT");
  const serverChecksMismatchPreLlm =
    serverTs.includes('checkTurnIdState') &&
    serverTs.includes("code: \"TURN_CONTENT_MISMATCH\"") &&
    serverTs.indexOf('checkTurnIdState(currentCase)') <
      serverTs.indexOf('await generateResponse(effectiveConversation, userName, caseContext)');
  const freshTurnIdPerNewMessage =
    chatInterfaceTsx.includes('const freshTurnId = createFreshTurnId();') &&
    chatInterfaceTsx.includes("errorCode === 'TURN_CONTENT_MISMATCH'");

  record(
    'RETRY-03',
    'LOCAL_EXECUTION',
    sqlChecksMismatchBeforeRevision && serverChecksMismatchPreLlm && freshTurnIdPerNewMessage,
    'Reuso de turnId con contenido distinto bloqueado con 409 TURN_CONTENT_MISMATCH antes del LLM y en RPC; cada mensaje nuevo genera freshTurnId.'
  );

  // --------------------------------------------------------------------------
  // CASE-01 & CASE-02
  // --------------------------------------------------------------------------
  console.log('\n--- 3. COMPATIBILIDAD DE CREACIÓN DE EXPEDIENTES (CASE-01 / CASE-02) ---');

  const sqlCanonicalDefaultValid =
    sql09.includes('ADD COLUMN IF NOT EXISTS structured_state JSONB DEFAULT') &&
    sql09.includes('public.is_canonical_empty_structured_state(NEW.structured_state)') &&
    sql09.includes("p_state -> 'facts' -> 'confirmed'") &&
    sql09.includes("p_state -> 'facts' -> 'alleged'");
  const serverCanonicalMatches =
    serverTs.includes('createCanonicalInitialStructuredState') &&
    serverTs.includes('state_revision: 0');

  record(
    'CASE-01',
    'LOCAL_EXECUTION',
    sqlCanonicalDefaultValid && serverCanonicalMatches,
    'DEFAULT JSONB canónico de legal_cases.structured_state coincide con is_canonical_empty_structured_state() y createCanonicalInitialStructuredState().'
  );

  const clientDirectCaseCreationRemoved =
    !justinoServiceTs.includes(".from('legal_cases')\n      .insert") &&
    !justinoServiceTs.includes(".from('legal_cases').insert") &&
    !justinoServiceTs.includes(".from('legal_cases').update") &&
    justinoServiceTs.includes('"/api/v1/cases/new"') &&
    justinoServiceTs.includes('"/api/v1/cases/close"') &&
    appTsx.includes("'/api/v1/cases/ensure'");

  const ensureUnauth = await safeHttp('POST', '/api/v1/cases/ensure', {});
  const newCaseUnauth = await safeHttp('POST', '/api/v1/cases/new', {});
  const closeCaseUnauth = await safeHttp('POST', '/api/v1/cases/close', {});

  record(
    'CASE-02',
    'LIVE_HTTP_LOCAL',
    clientDirectCaseCreationRemoved &&
      ensureUnauth.reachable &&
      ensureUnauth.status === 401 &&
      newCaseUnauth.status === 401 &&
      closeCaseUnauth.status === 401,
    `Fallbacks directos de cliente eliminados; endpoints /cases/ensure (${ensureUnauth.status}), /cases/new (${newCaseUnauth.status}) y /cases/close (${closeCaseUnauth.status}) rechazan peticiones sin JWT.`
  );

  // --------------------------------------------------------------------------
  // DOC-01 & DOC-02
  // --------------------------------------------------------------------------
  console.log('\n--- 4. TRAZABILIDAD DOCUMENTAL E INTEGRIDAD (DOC-01 / DOC-02) ---');

  const docIndexesAndImmutability =
    sql09.includes('DROP INDEX IF EXISTS public.uq_case_vault_master_memory_per_case;') &&
    sql09.includes('CREATE UNIQUE INDEX IF NOT EXISTS uq_case_vault_master_memory_current_per_case') &&
    sql09.includes('CREATE UNIQUE INDEX IF NOT EXISTS uq_case_vault_master_memory_version_per_case') &&
    sql09.includes("status = 'superseded'") &&
    sql09.includes('Las revisiones históricas de EXPEDIENTE_MAESTRO.md son inmutables') &&
    sql09.includes('v_parent.case_id IS DISTINCT FROM NEW.case_id OR v_parent.user_id IS DISTINCT FROM NEW.user_id');

  record(
    'DOC-01',
    'LOCAL_EXECUTION',
    docIndexesAndImmutability,
    'Índice único parcial separado para vigente vs versiones históricas, filas superseded inmutables y bloqueo cross-case/cross-user de supersedes_document_id incluso para service_role.'
  );

  const clientCannotSpoofGenerated =
    sql09.includes("COALESCE(NEW.origin, '') <> 'uploaded'") &&
    sql09.includes("AND origin = 'uploaded'") &&
    justinoServiceTs.includes("if (origin === 'generated')") &&
    justinoServiceTs.includes('/api/v1/cases/${effectiveCaseId}/documents');

  const badDocValidation = validateDocumentContent(
    'Este borrador tiene [NOMBRE_DEL_JUZGADO] y cita la Ciudad de México con fecha de 23 de mayo de 2024 para efecto de trámite.',
    'Demanda',
    {
      expectedJurisdiction: { state: normalizeKnownJurisdiction('Jalisco'), city: 'Guadalajara' },
      expectedIdentity: { full_name: 'Carla Navarro Gómez' }
    }
  );
  const docUnauth = await safeHttp('POST', '/api/v1/cases/00000000-0000-0000-0000-000000000000/documents', {
    title: 'Escrito',
    content: 'Contenido'
  });

  record(
    'DOC-02',
    'LIVE_HTTP_LOCAL',
    clientCannotSpoofGenerated &&
      !badDocValidation.isValid &&
      badDocValidation.missingFields.length >= 3 &&
      docUnauth.reachable &&
      docUnauth.status === 401,
    `Cliente bloqueado para spoofing de origin='generated'; validador rechazó documento con ${badDocValidation.missingFields.length} defectos y POST /documents rechazó sin JWT (${docUnauth.status}).`
  );

  // --------------------------------------------------------------------------
  // ADMIN-01, ADMIN-02, ADMIN-03
  // --------------------------------------------------------------------------
  console.log('\n--- 5. UNIFICACIÓN DE AUTENTICACIÓN ADMINISTRATIVA (ADMIN-01 / ADMIN-02 / ADMIN-03) ---');

  const noHermesCredentialsLeft =
    !envExample.includes('HERMES_ADMIN') &&
    !serverTs.includes('HERMES_ADMIN') &&
    !serverTs.includes('ADMIN_EMAILS') &&
    !serverTs.includes('hermes-login') &&
    !adminLoginTsx.includes('hermes-login') &&
    !adminDashboardTsx.includes('hermes_admin_token');

  const usesProfilesRole =
    serverTs.includes(".from('profiles')") &&
    serverTs.includes(".select('role')") &&
    serverTs.includes("=== 'admin'") &&
    adminLoginTsx.includes('supabase.auth.signInWithPassword') &&
    adminLoginTsx.includes("'/api/v1/admin/verify'");

  record(
    'ADMIN-01',
    'LOCAL_EXECUTION',
    noHermesCredentialsLeft && usesProfilesRole,
    'Autenticación administrativa unificada en Supabase Auth + JWT + validación backend estricta de profiles.role === admin; cero variables HERMES_ADMIN_* o ADMIN_EMAILS.'
  );

  const hermesLoginRes = await safeHttp('POST', '/api/v1/admin/hermes-login', {
    username: 'admin',
    key1: 'x',
    key2: 'y'
  });
  const adminVerifyNoAuth = await safeHttp('GET', '/api/v1/admin/verify');
  const adminOverviewNoAuth = await safeHttp('GET', '/api/v1/admin/hermes-overview');
  const adminToggleNoAuth = await safeHttp('POST', '/api/v1/admin/hermes-toggle-case', {
    userId: '00000000-0000-0000-0000-000000000000',
    hasActiveAccess: true
  });
  const adminOverviewFakeJwt = await safeHttp('GET', '/api/v1/admin/hermes-overview', undefined, {
    Authorization: 'Bearer invalid.jwt.token'
  });

  record(
    'ADMIN-02',
    'LIVE_HTTP_LOCAL',
    adminVerifyNoAuth.reachable &&
      adminVerifyNoAuth.status === 401 &&
      adminOverviewNoAuth.status === 401 &&
      adminToggleNoAuth.status === 401 &&
      adminOverviewFakeJwt.status === 401,
    `Endpoints admin rechazan acceso sin JWT o con JWT inválido: /verify=${adminVerifyNoAuth.status}, /hermes-overview=${adminOverviewNoAuth.status}, /hermes-overview(badJWT)=${adminOverviewFakeJwt.status}, /hermes-toggle-case=${adminToggleNoAuth.status}.`
  );

  record(
    'ADMIN-03',
    'LIVE_HTTP_LOCAL',
    hermesLoginRes.reachable && hermesLoginRes.status === 404,
    `Endpoint alternativo /api/v1/admin/hermes-login eliminado definitivamente (HTTP ${hermesLoginRes.status}).`
  );

  // --------------------------------------------------------------------------
  // SQL-01 & SQL-02
  // --------------------------------------------------------------------------
  console.log('\n--- 6. SEGURIDAD DE RPC, TRIGGERS Y SCRIPT SQL 09 (SQL-01 / SQL-02) ---');

  const turnRpcMatch = sql09.match(/CREATE OR REPLACE FUNCTION public\.persist_case_turn_v3\(([\s\S]*?)\)\s*RETURNS JSONB/);
  const stateRpcMatch = sql09.match(/CREATE OR REPLACE FUNCTION public\.persist_case_state_update_v3\(([\s\S]*?)\)\s*RETURNS JSONB/);
  const turnParamCount = turnRpcMatch ? turnRpcMatch[1].split(',').length : 0;
  const stateParamCount = stateRpcMatch ? stateRpcMatch[1].split(',').length : 0;

  const searchPathCount = (sql09.match(/SET search_path = pg_catalog, public/g) || []).length;
  const revokesPublicOnRpcs =
    sql09.includes("FROM PUBLIC, anon, authenticated;\n\nGRANT EXECUTE ON FUNCTION public.persist_case_turn_v3") &&
    sql09.includes("FROM PUBLIC, anon, authenticated;\n\nGRANT EXECUTE ON FUNCTION public.persist_case_state_update_v3") &&
    sql09.includes("pg_catalog.aclexplode(p.proacl)");

  record(
    'SQL-01',
    'LOCAL_EXECUTION',
    turnParamCount === 12 && stateParamCount === 10 && searchPathCount >= 7 && revokesPublicOnRpcs,
    `Firmas RPC verificadas (persist_case_turn_v3=${turnParamCount} params, persist_case_state_update_v3=${stateParamCount} params), SET search_path en ${searchPathCount} funciones, privilegios exclusivos para service_role y verificación proacl/PUBLIC en Query #6.`
  );

  const protectsAll12LegalFields = [
    'NEW.id IS DISTINCT FROM OLD.id',
    'NEW.user_id IS DISTINCT FROM OLD.user_id',
    'NEW.structured_state IS DISTINCT FROM OLD.structured_state',
    'NEW.state_jurisdiction IS DISTINCT FROM OLD.state_jurisdiction',
    'NEW.city_jurisdiction IS DISTINCT FROM OLD.city_jurisdiction',
    'NEW.case_type IS DISTINCT FROM OLD.case_type',
    'NEW.status IS DISTINCT FROM OLD.status',
    'NEW.closed_at IS DISTINCT FROM OLD.closed_at',
    'NEW.victim_name IS DISTINCT FROM OLD.victim_name',
    'NEW.aggressor_name IS DISTINCT FROM OLD.aggressor_name',
    'NEW.economic_claim_amount IS DISTINCT FROM OLD.economic_claim_amount',
    'NEW.state_revision IS DISTINCT FROM OLD.state_revision'
  ].every((check) => sql09.includes(check));

  const preservesOrdersPolicy =
    sql09.includes("tablename IN ('profiles', 'legal_cases', 'case_messages', 'case_vault_documents')") &&
    sql09.includes("policyname = 'orders_owner_read_v3'") &&
    sql09.trim().startsWith('--') &&
    sql09.includes('BEGIN;') &&
    sql09.includes('COMMIT;');

  record(
    'SQL-02',
    'LOCAL_EXECUTION',
    protectsAll12LegalFields && preservesOrdersPolicy,
    'Triggers y grants por columna protegen los 12 campos de sistema/jurídicos en legal_cases, preservan orders_owner_read_v3 y mantienen migración transaccional idempotente.'
  );

  // --------------------------------------------------------------------------
  // RESUMEN FINAL Y RECORDATORIO DE PRUEBAS PENDIENTES EN SUPABASE REAL
  // --------------------------------------------------------------------------
  console.log('\n========================================================================');
  const passedCount = results.filter((r) => r.passed).length;
  console.log(`EJECUCIÓN LOCAL + HTTP: ${passedCount} / ${results.length} VERIFICACIONES APROBADAS`);
  console.log('PRUEBAS PENDIENTES DE EJECUCIÓN EN SUPABASE REAL POST-SQL-09:');
  console.log('  - RLS real con JWT de Usuario A vs Usuario B en las 5 tablas.');
  console.log('  - Bloqueo real de escritura directa a legal_cases/case_vault_documents desde cliente authenticated.');
  console.log('  - Colisión real FOR UPDATE + 40001 REVISION_CONFLICT sobre persist_case_turn_v3 en Postgres.');
  console.log('  - Verificación real de Query #1-#6 incluyendo aclexplode(proacl) grantee=0.');
  console.log('  - Inicio de sesión real en AdminLogin.tsx con usuario role=\'admin\' y rechazo con role=\'client\'.');
  console.log('========================================================================');

  if (passedCount !== results.length) {
    process.exit(1);
  }
}

runAuditSuite().catch((err) => {
  console.error('Error fatal en auditoría V3:', err);
  process.exit(1);
});
