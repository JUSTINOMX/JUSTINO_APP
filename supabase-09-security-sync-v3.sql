-- ============================================================================
-- JUSTINO AI LEGAL // SQL 09 DEFINITIVO: CONCURRENCIA OPTIMISTA, TRAZABILIDAD
-- DOCUMENTAL INMUTABLE Y HARDENING INTEGRAL V3
-- ============================================================================
-- Basado en el esquema real auditado de Supabase de producción.
-- Idempotente, transaccional y compatible con las columnas reales:
--   - case_messages.sources (ARRAY / text[])
--   - legal_cases.state_jurisdiction (TEXT NOT NULL)
--   - legal_cases.city_jurisdiction (TEXT NOT NULL)
--   - legal_cases.structured_state (JSONB con DEFAULT canónico completo)
--   - orders.amount_total (INTEGER)
--   - profiles.has_active_access (BOOLEAN), profiles.role (TEXT), profiles.stripe_customer_id (UNIQUE)
--
-- NO repetir ni revertir SQL 06, 07 y 08 ya aplicados manualmente en producción:
--   - Mantiene orders_owner_read_v3 y privilegios de escritura en orders solo para service_role.
--   - Mantiene updated_at en case_vault_documents y los 4 índices ya creados.
--   - Mantiene FKs ON DELETE CASCADE ya existentes.
--
-- NO ejecutar automáticamente desde código; revisar y ejecutar manualmente en Supabase SQL Editor.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. EXTENSIONES Y COLUMNAS ADITIVAS COMPATIBLES CON PRODUCCIÓN
-- ----------------------------------------------------------------------------

-- 1.1 Asegurar columnas de cierre, revisión optimista y memoria estructurada en legal_cases
ALTER TABLE public.legal_cases
  ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS structured_state JSONB DEFAULT '{
    "identity": {
      "full_name": null,
      "address": null,
      "city": null,
      "state": null,
      "postal_code": null
    },
    "jurisdiction": {
      "country": "México",
      "state": null,
      "city": null,
      "judicial_district": null,
      "authority": null,
      "confirmed": false
    },
    "participants": [],
    "facts": {
      "confirmed": [],
      "alleged": [],
      "unknown": [],
      "contradictions": []
    },
    "evidence": [],
    "dates": [],
    "amounts": [],
    "strategy": {
      "current": null,
      "reason": null,
      "alternatives": [],
      "pending_questions": []
    },
    "actions": [],
    "decisions": [],
    "document_state": {
      "current_documents": [],
      "pending_documents": []
    }
  }'::jsonb,
  ADD COLUMN IF NOT EXISTS state_revision BIGINT NOT NULL DEFAULT 0;

-- 1.2 Asegurar columna turn_id en case_messages para idempotencia persistente real por turno
ALTER TABLE public.case_messages
  ADD COLUMN IF NOT EXISTS turn_id TEXT;

-- 1.3 Asegurar columnas de versionado y trazabilidad en case_vault_documents
ALTER TABLE public.case_vault_documents
  ADD COLUMN IF NOT EXISTS version INTEGER DEFAULT 1,
  ADD COLUMN IF NOT EXISTS is_latest BOOLEAN DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'current',
  ADD COLUMN IF NOT EXISTS origin TEXT DEFAULT 'generated',
  ADD COLUMN IF NOT EXISTS path TEXT,
  ADD COLUMN IF NOT EXISTS url TEXT,
  ADD COLUMN IF NOT EXISTS type TEXT DEFAULT 'application/pdf',
  ADD COLUMN IF NOT EXISTS supersedes_document_id UUID REFERENCES public.case_vault_documents(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

-- 1.4 Asegurar columnas auxiliares de perfiles (sin alterar tipos existentes)
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS full_name TEXT,
  ADD COLUMN IF NOT EXISTS display_name TEXT,
  ADD COLUMN IF NOT EXISTS username TEXT,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

-- ----------------------------------------------------------------------------
-- 2. ÍNDICES DE IDEMPOTENCIA, TRAZABILIDAD HISTÓRICA Y RENDIMIENTO
-- ----------------------------------------------------------------------------

-- 2.1 Índice único parcial por turno y rol para idempotencia real bajo concurrencia/reintentos
CREATE UNIQUE INDEX IF NOT EXISTS uq_case_messages_case_turn_role
ON public.case_messages (case_id, turn_id, role)
WHERE turn_id IS NOT NULL;

-- 2.2 Trazabilidad real de EXPEDIENTE_MAESTRO.md:
--     Sustituir el índice único global anterior por DOS índices:
--       (a) Solo UN documento maestro vigente (is_latest = TRUE AND status = 'current') por expediente.
--       (b) Cada revisión histórica conserva su fila inmutable identificada por (case_id, version).
DROP INDEX IF EXISTS public.uq_case_vault_master_memory_per_case;

CREATE UNIQUE INDEX IF NOT EXISTS uq_case_vault_master_memory_current_per_case
ON public.case_vault_documents (case_id)
WHERE UPPER(title) = 'EXPEDIENTE_MAESTRO.MD'
  AND is_latest = TRUE
  AND status = 'current';

CREATE UNIQUE INDEX IF NOT EXISTS uq_case_vault_master_memory_version_per_case
ON public.case_vault_documents (case_id, version)
WHERE UPPER(title) = 'EXPEDIENTE_MAESTRO.MD';

-- 2.3 Índices complementarios en case_vault_documents
CREATE INDEX IF NOT EXISTS idx_case_vault_user_case
ON public.case_vault_documents (user_id, case_id);

CREATE INDEX IF NOT EXISTS idx_case_vault_supersedes
ON public.case_vault_documents (supersedes_document_id)
WHERE supersedes_document_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 3. FUNCIONES AUXILIARES DE SEGURIDAD Y VALIDACIÓN ESTRUCTURAL
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.is_privileged_db_role()
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  jwt_role TEXT;
BEGIN
  jwt_role := COALESCE(
    NULLIF(pg_catalog.current_setting('request.jwt.claim.role', true), ''),
    NULLIF((NULLIF(pg_catalog.current_setting('request.jwt.claims', true), '')::jsonb ->> 'role'), '')
  );

  IF jwt_role = 'service_role' THEN
    RETURN TRUE;
  END IF;

  -- Permite ejecución administrativa directa desde SQL Editor / consola DBA cuando no hay JWT
  IF jwt_role IS NULL AND current_user IN ('postgres', 'supabase_admin') THEN
    RETURN TRUE;
  END IF;

  RETURN FALSE;
END;
$$;

REVOKE ALL ON FUNCTION public.is_privileged_db_role() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_privileged_db_role() TO authenticated, service_role;

-- Valida que structured_state al crear un expediente desde cliente sea únicamente
-- vacío '{}' o el esqueleto canónico sin hechos, estrategias ni banderas privilegiadas.
CREATE OR REPLACE FUNCTION public.is_canonical_empty_structured_state(p_state JSONB)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_keys TEXT[];
  v_allowed TEXT[] := ARRAY[
    'identity', 'jurisdiction', 'participants', 'facts',
    'evidence', 'dates', 'amounts', 'strategy',
    'actions', 'decisions', 'document_state'
  ];
  k TEXT;
BEGIN
  IF p_state IS NULL OR p_state = '{}'::jsonb THEN
    RETURN TRUE;
  END IF;

  IF pg_catalog.jsonb_typeof(p_state) <> 'object' THEN
    RETURN FALSE;
  END IF;

  SELECT ARRAY(SELECT pg_catalog.jsonb_object_keys(p_state)) INTO v_keys;
  FOREACH k IN ARRAY v_keys LOOP
    IF NOT (k = ANY(v_allowed)) THEN
      RETURN FALSE;
    END IF;
  END LOOP;

  -- Bloquear identidad pre-inyectada o confirmaciones de jurisdicción falsas
  IF NULLIF(BTRIM(COALESCE(p_state -> 'identity' ->> 'full_name', '')), '') IS NOT NULL THEN
    RETURN FALSE;
  END IF;
  IF COALESCE((p_state -> 'jurisdiction' ->> 'confirmed')::boolean, FALSE) IS TRUE THEN
    RETURN FALSE;
  END IF;
  IF NULLIF(BTRIM(COALESCE(p_state -> 'jurisdiction' ->> 'state', '')), '') IS NOT NULL
     OR NULLIF(BTRIM(COALESCE(p_state -> 'jurisdiction' ->> 'city', '')), '') IS NOT NULL THEN
    RETURN FALSE;
  END IF;

  -- Bloquear estrategia o hechos pre-inyectados (y cualquier tipo no-arreglo en colecciones)
  IF (
    (p_state ? 'identity' AND pg_catalog.jsonb_typeof(p_state -> 'identity') <> 'object')
    OR (p_state ? 'jurisdiction' AND pg_catalog.jsonb_typeof(p_state -> 'jurisdiction') <> 'object')
    OR (p_state ? 'strategy' AND pg_catalog.jsonb_typeof(p_state -> 'strategy') <> 'object')
    OR (p_state ? 'document_state' AND pg_catalog.jsonb_typeof(p_state -> 'document_state') <> 'object')
    OR (NULLIF(BTRIM(COALESCE(p_state -> 'strategy' ->> 'current', '')), '') IS NOT NULL)
    OR (p_state ? 'facts' AND (pg_catalog.jsonb_typeof(p_state -> 'facts') <> 'object'))
    OR (CASE WHEN (p_state -> 'facts') ? 'confirmed' THEN pg_catalog.jsonb_typeof(p_state -> 'facts' -> 'confirmed') <> 'array' OR pg_catalog.jsonb_array_length(p_state -> 'facts' -> 'confirmed') > 0 ELSE FALSE END)
    OR (CASE WHEN (p_state -> 'facts') ? 'alleged' THEN pg_catalog.jsonb_typeof(p_state -> 'facts' -> 'alleged') <> 'array' OR pg_catalog.jsonb_array_length(p_state -> 'facts' -> 'alleged') > 0 ELSE FALSE END)
    OR (CASE WHEN (p_state -> 'facts') ? 'alleged_unverified' THEN pg_catalog.jsonb_typeof(p_state -> 'facts' -> 'alleged_unverified') <> 'array' OR pg_catalog.jsonb_array_length(p_state -> 'facts' -> 'alleged_unverified') > 0 ELSE FALSE END)
    OR (CASE WHEN (p_state -> 'facts') ? 'unknown' THEN pg_catalog.jsonb_typeof(p_state -> 'facts' -> 'unknown') <> 'array' OR pg_catalog.jsonb_array_length(p_state -> 'facts' -> 'unknown') > 0 ELSE FALSE END)
    OR (CASE WHEN (p_state -> 'facts') ? 'contradictions' THEN pg_catalog.jsonb_typeof(p_state -> 'facts' -> 'contradictions') <> 'array' OR pg_catalog.jsonb_array_length(p_state -> 'facts' -> 'contradictions') > 0 ELSE FALSE END)
    OR (CASE WHEN p_state ? 'participants' THEN pg_catalog.jsonb_typeof(p_state -> 'participants') <> 'array' OR pg_catalog.jsonb_array_length(p_state -> 'participants') > 0 ELSE FALSE END)
    OR (CASE WHEN p_state ? 'evidence' THEN pg_catalog.jsonb_typeof(p_state -> 'evidence') <> 'array' OR pg_catalog.jsonb_array_length(p_state -> 'evidence') > 0 ELSE FALSE END)
    OR (CASE WHEN p_state ? 'dates' THEN pg_catalog.jsonb_typeof(p_state -> 'dates') <> 'array' OR pg_catalog.jsonb_array_length(p_state -> 'dates') > 0 ELSE FALSE END)
    OR (CASE WHEN p_state ? 'amounts' THEN pg_catalog.jsonb_typeof(p_state -> 'amounts') <> 'array' OR pg_catalog.jsonb_array_length(p_state -> 'amounts') > 0 ELSE FALSE END)
    OR (CASE WHEN p_state ? 'actions' THEN pg_catalog.jsonb_typeof(p_state -> 'actions') <> 'array' OR pg_catalog.jsonb_array_length(p_state -> 'actions') > 0 ELSE FALSE END)
    OR (CASE WHEN p_state ? 'decisions' THEN pg_catalog.jsonb_typeof(p_state -> 'decisions') <> 'array' OR pg_catalog.jsonb_array_length(p_state -> 'decisions') > 0 ELSE FALSE END)
    OR (CASE WHEN (p_state -> 'strategy') ? 'alternatives' THEN pg_catalog.jsonb_typeof(p_state -> 'strategy' -> 'alternatives') <> 'array' OR pg_catalog.jsonb_array_length(p_state -> 'strategy' -> 'alternatives') > 0 ELSE FALSE END)
    OR (CASE WHEN (p_state -> 'strategy') ? 'pending_questions' THEN pg_catalog.jsonb_typeof(p_state -> 'strategy' -> 'pending_questions') <> 'array' OR pg_catalog.jsonb_array_length(p_state -> 'strategy' -> 'pending_questions') > 0 ELSE FALSE END)
    OR (CASE WHEN (p_state -> 'document_state') ? 'current_documents' THEN pg_catalog.jsonb_typeof(p_state -> 'document_state' -> 'current_documents') <> 'array' OR pg_catalog.jsonb_array_length(p_state -> 'document_state' -> 'current_documents') > 0 ELSE FALSE END)
    OR (CASE WHEN (p_state -> 'document_state') ? 'pending_documents' THEN pg_catalog.jsonb_typeof(p_state -> 'document_state' -> 'pending_documents') <> 'array' OR pg_catalog.jsonb_array_length(p_state -> 'document_state' -> 'pending_documents') > 0 ELSE FALSE END)
  ) THEN
    RETURN FALSE;
  END IF;

  RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.is_canonical_empty_structured_state(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_canonical_empty_structured_state(JSONB) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 4. TRIGGERS DE PROTECCIÓN DE COLUMNAS, CAMPOS JURÍDICOS Y PROCEDENCIA
-- ----------------------------------------------------------------------------

-- 4.1 Protección de columnas sensibles en public.profiles
CREATE OR REPLACE FUNCTION public.fn_protect_profiles_privileged_fields()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NOT public.is_privileged_db_role() THEN
    IF TG_OP = 'INSERT' THEN
      NEW.role := 'client';
      NEW.has_active_access := FALSE;
      NEW.stripe_customer_id := NULL;
      RETURN NEW;
    ELSIF TG_OP = 'UPDATE' THEN
      IF NEW.id IS DISTINCT FROM OLD.id
         OR NEW.role IS DISTINCT FROM OLD.role
         OR NEW.has_active_access IS DISTINCT FROM OLD.has_active_access
         OR NEW.stripe_customer_id IS DISTINCT FROM OLD.stripe_customer_id
         OR NEW.email IS DISTINCT FROM OLD.email THEN
        RAISE EXCEPTION 'FORBIDDEN: Las columnas privilegiadas de profiles solo pueden modificarse desde backend autorizado.'
          USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_profiles_privileged_fields ON public.profiles;
CREATE TRIGGER trg_protect_profiles_privileged_fields
BEFORE INSERT OR UPDATE ON public.profiles
FOR EACH ROW
EXECUTE FUNCTION public.fn_protect_profiles_privileged_fields();

-- 4.2 Protección integral de campos jurídicos y estado en public.legal_cases
--     Compatible con el DEFAULT JSONB canónico de producción en INSERT, pero
--     impide inyección de hechos/estrategias y bloquea alteraciones directas sobre
--     cualquier campo jurídico protegido en UPDATE desde cliente.
CREATE OR REPLACE FUNCTION public.fn_protect_legal_cases_system_fields()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NOT public.is_privileged_db_role() THEN
    IF TG_OP = 'INSERT' THEN
      IF NOT public.is_canonical_empty_structured_state(NEW.structured_state) THEN
        RAISE EXCEPTION 'FORBIDDEN: No se permite inyectar hechos, estrategias ni estados privilegiados desde el cliente.'
          USING ERRCODE = '42501';
      END IF;

      IF COALESCE(NEW.status, 'active') <> 'active'
         OR NEW.closed_at IS NOT NULL
         OR COALESCE(NEW.state_revision, 0) <> 0
         OR COALESCE(NEW.case_type, 'general') <> 'general'
         OR COALESCE(NEW.state_jurisdiction, 'Por definir') <> 'Por definir'
         OR COALESCE(NEW.city_jurisdiction, 'Por definir') <> 'Por definir'
         OR NEW.victim_name IS NOT NULL
         OR NEW.aggressor_name IS NOT NULL
         OR NEW.economic_claim_amount IS NOT NULL THEN
        RAISE EXCEPTION 'FORBIDDEN: Los campos jurídicos iniciales solo pueden establecerse mediante el backend autorizado.'
          USING ERRCODE = '42501';
      END IF;

      NEW.status := 'active';
      NEW.closed_at := NULL;
      NEW.state_revision := 0;
    ELSIF TG_OP = 'UPDATE' THEN
      IF NEW.id IS DISTINCT FROM OLD.id
         OR NEW.user_id IS DISTINCT FROM OLD.user_id
         OR NEW.structured_state IS DISTINCT FROM OLD.structured_state
         OR NEW.state_jurisdiction IS DISTINCT FROM OLD.state_jurisdiction
         OR NEW.city_jurisdiction IS DISTINCT FROM OLD.city_jurisdiction
         OR NEW.case_type IS DISTINCT FROM OLD.case_type
         OR NEW.status IS DISTINCT FROM OLD.status
         OR NEW.closed_at IS DISTINCT FROM OLD.closed_at
         OR NEW.victim_name IS DISTINCT FROM OLD.victim_name
         OR NEW.aggressor_name IS DISTINCT FROM OLD.aggressor_name
         OR NEW.economic_claim_amount IS DISTINCT FROM OLD.economic_claim_amount
         OR NEW.state_revision IS DISTINCT FROM OLD.state_revision THEN
        RAISE EXCEPTION 'FORBIDDEN: Los campos jurídicos y el estado del expediente solo pueden modificarse desde el backend autorizado.'
          USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_legal_cases_system_fields ON public.legal_cases;
CREATE TRIGGER trg_protect_legal_cases_system_fields
BEFORE INSERT OR UPDATE ON public.legal_cases
FOR EACH ROW
EXECUTE FUNCTION public.fn_protect_legal_cases_system_fields();

-- 4.3 Protección de procedencia, versionado e inmutabilidad en public.case_vault_documents
DROP TRIGGER IF EXISTS trg_protect_master_memory_document ON public.case_vault_documents;

CREATE OR REPLACE FUNCTION public.fn_protect_case_vault_documents_integrity()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_parent RECORD;
BEGIN
  -- Regla universal (incluso para service_role): integridad referencial de versiones dentro del MISMO expediente
  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.supersedes_document_id IS NOT NULL THEN
    IF NEW.supersedes_document_id = NEW.id THEN
      RAISE EXCEPTION 'FORBIDDEN: Un documento no puede reemplazarse a sí mismo.'
        USING ERRCODE = '42501';
    END IF;

    SELECT id, case_id, user_id
    INTO v_parent
    FROM public.case_vault_documents
    WHERE id = NEW.supersedes_document_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'INVALID_REFERENCE: El documento padre indicado en supersedes_document_id no existe.'
        USING ERRCODE = '23503';
    END IF;

    IF v_parent.case_id IS DISTINCT FROM NEW.case_id OR v_parent.user_id IS DISTINCT FROM NEW.user_id THEN
      RAISE EXCEPTION 'FORBIDDEN: No se permite vincular supersedes_document_id con un documento de otro expediente o usuario.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Regla universal: las revisiones históricas de EXPEDIENTE_MAESTRO.md marcadas como superseded son inmutables
  IF TG_OP = 'UPDATE'
     AND OLD.origin = 'system_memory'
     AND UPPER(COALESCE(OLD.title, '')) = 'EXPEDIENTE_MAESTRO.MD'
     AND OLD.status = 'superseded' THEN
    IF NEW.legal_content IS DISTINCT FROM OLD.legal_content
       OR NEW.version IS DISTINCT FROM OLD.version
       OR NEW.case_id IS DISTINCT FROM OLD.case_id
       OR NEW.user_id IS DISTINCT FROM OLD.user_id
       OR NEW.origin IS DISTINCT FROM OLD.origin
       OR NEW.supersedes_document_id IS DISTINCT FROM OLD.supersedes_document_id
       OR NEW.status IS DISTINCT FROM OLD.status
       OR NEW.is_latest IS DISTINCT FROM OLD.is_latest THEN
      RAISE EXCEPTION 'FORBIDDEN: Las revisiones históricas de EXPEDIENTE_MAESTRO.md son inmutables.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF TG_OP = 'DELETE'
     AND OLD.origin = 'system_memory'
     AND UPPER(COALESCE(OLD.title, '')) = 'EXPEDIENTE_MAESTRO.MD'
     AND NOT public.is_privileged_db_role() THEN
    RAISE EXCEPTION 'FORBIDDEN: EXPEDIENTE_MAESTRO.md no puede eliminarse desde el cliente.'
      USING ERRCODE = '42501';
  END IF;

  -- Reglas estrictas para roles de cliente (anon / authenticated)
  IF NOT public.is_privileged_db_role() THEN
    IF TG_OP = 'INSERT' THEN
      IF COALESCE(NEW.origin, '') <> 'uploaded' THEN
        RAISE EXCEPTION 'FORBIDDEN: El cliente únicamente puede registrar documentos con origin=uploaded.'
          USING ERRCODE = '42501';
      END IF;
      IF UPPER(COALESCE(NEW.title, '')) = 'EXPEDIENTE_MAESTRO.MD' THEN
        RAISE EXCEPTION 'FORBIDDEN: EXPEDIENTE_MAESTRO.md solo puede generarse desde el backend autorizado.'
          USING ERRCODE = '42501';
      END IF;
    ELSIF TG_OP = 'UPDATE' THEN
      IF COALESCE(OLD.origin, '') IN ('system_memory', 'generated')
         OR UPPER(COALESCE(OLD.title, '')) = 'EXPEDIENTE_MAESTRO.MD' THEN
        RAISE EXCEPTION 'FORBIDDEN: Los documentos generados por Justino y la memoria maestra son de solo lectura para el cliente.'
          USING ERRCODE = '42501';
      END IF;

      IF NEW.id IS DISTINCT FROM OLD.id
         OR NEW.case_id IS DISTINCT FROM OLD.case_id
         OR NEW.user_id IS DISTINCT FROM OLD.user_id
         OR NEW.origin IS DISTINCT FROM OLD.origin
         OR NEW.supersedes_document_id IS DISTINCT FROM OLD.supersedes_document_id
         OR NEW.version IS DISTINCT FROM OLD.version
         OR NEW.title IS DISTINCT FROM OLD.title THEN
        RAISE EXCEPTION 'FORBIDDEN: No se permite alterar id, expediente, titularidad, procedencia ni versión de documentos desde el cliente.'
          USING ERRCODE = '42501';
      END IF;
    ELSIF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION 'FORBIDDEN: La eliminación directa de documentos desde el cliente está deshabilitada.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_case_vault_documents_integrity ON public.case_vault_documents;
CREATE TRIGGER trg_protect_case_vault_documents_integrity
BEFORE INSERT OR UPDATE OR DELETE ON public.case_vault_documents
FOR EACH ROW
EXECUTE FUNCTION public.fn_protect_case_vault_documents_integrity();

-- ----------------------------------------------------------------------------
-- 5. HARDENING DE PRIVILEGIOS Y RLS EN LAS 5 TABLAS PRINCIPALES
-- ----------------------------------------------------------------------------

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.legal_cases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.case_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.case_vault_documents ENABLE ROW LEVEL SECURITY;

-- 5.1 Limpiar TODAS las políticas previas de profiles, legal_cases, case_messages y case_vault_documents
--     (orders conserva orders_owner_read_v3 de auditoría previa)
DO $$
DECLARE
  pol RECORD;
BEGIN
  FOR pol IN
    SELECT tablename, policyname
    FROM pg_catalog.pg_policies
    WHERE schemaname = 'public'
      AND tablename IN ('profiles', 'legal_cases', 'case_messages', 'case_vault_documents')
  LOOP
    EXECUTE pg_catalog.format('DROP POLICY IF EXISTS %I ON public.%I', pol.policyname, pol.tablename);
  END LOOP;
END $$;

-- 5.2 PUBLIC.PROFILES
REVOKE ALL ON public.profiles FROM PUBLIC, anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER, REFERENCES ON public.profiles FROM authenticated;
GRANT SELECT ON public.profiles TO authenticated;
GRANT UPDATE (full_name, display_name, username, updated_at) ON public.profiles TO authenticated;

CREATE POLICY "profiles_owner_select_v3"
ON public.profiles FOR SELECT
TO authenticated
USING (auth.uid() = id);

CREATE POLICY "profiles_owner_update_v3"
ON public.profiles FOR UPDATE
TO authenticated
USING (auth.uid() = id)
WITH CHECK (auth.uid() = id);

-- 5.3 PUBLIC.ORDERS
REVOKE ALL ON public.orders FROM PUBLIC, anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER, REFERENCES ON public.orders FROM authenticated;
GRANT SELECT ON public.orders TO authenticated;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policies
    WHERE schemaname = 'public' AND tablename = 'orders' AND policyname = 'orders_owner_read_v3'
  ) THEN
    CREATE POLICY "orders_owner_read_v3"
    ON public.orders FOR SELECT
    TO authenticated
    USING (auth.uid() = user_id);
  END IF;
END $$;

-- 5.4 PUBLIC.LEGAL_CASES: solo lectura y actualización de título desde cliente;
--     campos jurídicos, estado y creación canónica protegidos por privilegios y trigger.
REVOKE ALL ON public.legal_cases FROM PUBLIC, anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER, REFERENCES ON public.legal_cases FROM authenticated;
GRANT SELECT, INSERT ON public.legal_cases TO authenticated;
GRANT UPDATE (title, updated_at) ON public.legal_cases TO authenticated;

CREATE POLICY "legal_cases_select_owner_v3"
ON public.legal_cases FOR SELECT
TO authenticated
USING (auth.uid() = user_id);

CREATE POLICY "legal_cases_insert_owner_v3"
ON public.legal_cases FOR INSERT
TO authenticated
WITH CHECK (
  auth.uid() = user_id
  AND COALESCE(status, 'active') = 'active'
  AND closed_at IS NULL
  AND COALESCE(state_revision, 0) = 0
);

CREATE POLICY "legal_cases_update_owner_v3"
ON public.legal_cases FOR UPDATE
TO authenticated
USING (auth.uid() = user_id)
WITH CHECK (auth.uid() = user_id);

-- 5.5 PUBLIC.CASE_MESSAGES: solo lectura para propietario del expediente
REVOKE ALL ON public.case_messages FROM PUBLIC, anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER, REFERENCES ON public.case_messages FROM authenticated;
GRANT SELECT ON public.case_messages TO authenticated;

CREATE POLICY "case_messages_select_case_owner_v3"
ON public.case_messages FOR SELECT
TO authenticated
USING (
  auth.uid() = user_id
  AND EXISTS (
    SELECT 1 FROM public.legal_cases lc
    WHERE lc.id = case_messages.case_id
      AND lc.user_id = auth.uid()
  )
);

-- 5.6 PUBLIC.CASE_VAULT_DOCUMENTS: validación cruzada de user_id + case_id;
--     cliente únicamente puede subir origin='uploaded', sin falsificar generated/system_memory.
REVOKE ALL ON public.case_vault_documents FROM PUBLIC, anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER, REFERENCES ON public.case_vault_documents FROM authenticated;
GRANT SELECT, INSERT ON public.case_vault_documents TO authenticated;
GRANT UPDATE (status, is_latest, updated_at) ON public.case_vault_documents TO authenticated;

CREATE POLICY "case_vault_documents_select_case_owner_v3"
ON public.case_vault_documents FOR SELECT
TO authenticated
USING (
  auth.uid() = user_id
  AND EXISTS (
    SELECT 1 FROM public.legal_cases lc
    WHERE lc.id = case_vault_documents.case_id
      AND lc.user_id = auth.uid()
  )
);

CREATE POLICY "case_vault_documents_insert_case_owner_v3"
ON public.case_vault_documents FOR INSERT
TO authenticated
WITH CHECK (
  auth.uid() = user_id
  AND EXISTS (
    SELECT 1 FROM public.legal_cases lc
    WHERE lc.id = case_vault_documents.case_id
      AND lc.user_id = auth.uid()
  )
  AND origin = 'uploaded'
  AND UPPER(COALESCE(title, '')) <> 'EXPEDIENTE_MAESTRO.MD'
);

CREATE POLICY "case_vault_documents_update_case_owner_v3"
ON public.case_vault_documents FOR UPDATE
TO authenticated
USING (
  auth.uid() = user_id
  AND EXISTS (
    SELECT 1 FROM public.legal_cases lc
    WHERE lc.id = case_vault_documents.case_id
      AND lc.user_id = auth.uid()
  )
  AND origin = 'uploaded'
  AND UPPER(COALESCE(title, '')) <> 'EXPEDIENTE_MAESTRO.MD'
)
WITH CHECK (
  auth.uid() = user_id
  AND EXISTS (
    SELECT 1 FROM public.legal_cases lc
    WHERE lc.id = case_vault_documents.case_id
      AND lc.user_id = auth.uid()
  )
  AND origin = 'uploaded'
  AND UPPER(COALESCE(title, '')) <> 'EXPEDIENTE_MAESTRO.MD'
);

-- ----------------------------------------------------------------------------
-- 6. RPC TRANSACCIONAL ATÓMICA PARA TURNOS CON CONCURRENCIA OPTIMISTA (V3)
-- ----------------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.persist_case_turn_v3(
  UUID, UUID, TEXT, TEXT, TEXT, TEXT[], JSONB, TEXT, TEXT, TEXT, TEXT, INTEGER
);

CREATE OR REPLACE FUNCTION public.persist_case_turn_v3(
  p_case_id UUID,
  p_user_id UUID,
  p_turn_id TEXT,
  p_expected_revision BIGINT,
  p_user_content TEXT,
  p_assistant_content TEXT,
  p_assistant_sources TEXT[] DEFAULT ARRAY[]::TEXT[],
  p_structured_state JSONB DEFAULT NULL,
  p_state_jurisdiction TEXT DEFAULT NULL,
  p_city_jurisdiction TEXT DEFAULT NULL,
  p_victim_name TEXT DEFAULT NULL,
  p_master_markdown TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_case RECORD;
  v_existing_user RECORD;
  v_existing_assistant RECORD;
  v_curr_master RECORD;
  v_user_msg_id UUID;
  v_assistant_msg_id UUID;
  v_vault_doc_id UUID;
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  v_state_jur TEXT;
  v_city_jur TEXT;
  v_victim TEXT;
  v_doc_version INTEGER := 1;
  v_new_revision BIGINT;
  v_effective_state JSONB;
BEGIN
  IF NOT public.is_privileged_db_role() THEN
    RAISE EXCEPTION 'FORBIDDEN: persist_case_turn_v3 solo puede ejecutarse desde backend autorizado.'
      USING ERRCODE = '42501';
  END IF;

  IF p_case_id IS NULL OR p_user_id IS NULL OR NULLIF(BTRIM(COALESCE(p_turn_id, '')), '') IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENT: p_case_id, p_user_id y p_turn_id son obligatorios.'
      USING ERRCODE = '22023';
  END IF;

  -- 1. Bloqueo exclusivo de fila del expediente + verificación de propiedad
  SELECT id, user_id, status, state_jurisdiction, city_jurisdiction, victim_name, state_revision
  INTO v_case
  FROM public.legal_cases
  WHERE id = p_case_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'CASE_NOT_FOUND: Expediente % no existe.', p_case_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_case.user_id IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'FORBIDDEN: El expediente % no pertenece al usuario %.', p_case_id, p_user_id
      USING ERRCODE = '42501';
  END IF;

  IF v_case.status = 'closed' THEN
    RAISE EXCEPTION 'CASE_CLOSED: El expediente % está cerrado.', p_case_id
      USING ERRCODE = '42501';
  END IF;

  -- 2. Validar turn_id existente ANTES de validar revisión (idempotencia real y detección de colisión)
  SELECT id, content
  INTO v_existing_user
  FROM public.case_messages
  WHERE case_id = p_case_id
    AND turn_id = p_turn_id
    AND role = 'user'
  LIMIT 1;

  IF FOUND AND NULLIF(BTRIM(COALESCE(p_user_content, '')), '') IS NOT NULL THEN
    IF BTRIM(v_existing_user.content) IS DISTINCT FROM BTRIM(p_user_content) THEN
      RAISE EXCEPTION 'TURN_CONTENT_MISMATCH: El turnId % ya existe con un contenido distinto.', p_turn_id
        USING ERRCODE = '22023';
    END IF;
  END IF;

  SELECT id, content, sources
  INTO v_existing_assistant
  FROM public.case_messages
  WHERE case_id = p_case_id
    AND turn_id = p_turn_id
    AND role = 'assistant'
  LIMIT 1;

  IF FOUND THEN
    SELECT version INTO v_doc_version
    FROM public.case_vault_documents
    WHERE case_id = p_case_id
      AND UPPER(title) = 'EXPEDIENTE_MAESTRO.MD'
      AND is_latest = TRUE
      AND status = 'current'
    LIMIT 1;

    RETURN pg_catalog.jsonb_build_object(
      'success', true,
      'idempotent_hit', true,
      'assistant_message_id', v_existing_assistant.id,
      'existing_assistant_content', v_existing_assistant.content,
      'existing_assistant_sources', COALESCE(v_existing_assistant.sources, ARRAY[]::TEXT[]),
      'state_revision', v_case.state_revision,
      'version', COALESCE(v_doc_version, 1)
    );
  END IF;

  -- 3. Control optimista de concurrencia: rechazar escritura si el expediente avanzó de revisión
  IF p_expected_revision IS NULL OR v_case.state_revision IS DISTINCT FROM p_expected_revision THEN
    RAISE EXCEPTION 'REVISION_CONFLICT: Expediente % modificado concurrentemente (esperada %, actual %).',
      p_case_id, p_expected_revision, v_case.state_revision
      USING ERRCODE = '40001';
  END IF;

  -- 4. Insertar mensaje de usuario y mensaje de asistente (ARRAY text[])
  IF NULLIF(BTRIM(COALESCE(p_user_content, '')), '') IS NOT NULL THEN
    INSERT INTO public.case_messages (
      case_id, user_id, role, content, sources, turn_id, created_at
    )
    VALUES (
      p_case_id, p_user_id, 'user', p_user_content, ARRAY[]::TEXT[], p_turn_id, v_now
    )
    ON CONFLICT (case_id, turn_id, role) WHERE turn_id IS NOT NULL
    DO NOTHING
    RETURNING id INTO v_user_msg_id;

    IF v_user_msg_id IS NULL THEN
      SELECT id INTO v_user_msg_id
      FROM public.case_messages
      WHERE case_id = p_case_id AND turn_id = p_turn_id AND role = 'user'
      LIMIT 1;
    END IF;
  END IF;

  IF NULLIF(BTRIM(COALESCE(p_assistant_content, '')), '') IS NOT NULL THEN
    INSERT INTO public.case_messages (
      case_id, user_id, role, content, sources, turn_id, created_at
    )
    VALUES (
      p_case_id,
      p_user_id,
      'assistant',
      p_assistant_content,
      COALESCE(p_assistant_sources, ARRAY[]::TEXT[]),
      p_turn_id,
      v_now + INTERVAL '1 millisecond'
    )
    ON CONFLICT (case_id, turn_id, role) WHERE turn_id IS NOT NULL
    DO NOTHING
    RETURNING id INTO v_assistant_msg_id;
  END IF;

  -- 5. Calcular versión documental autoritativa en BD y conservar revisión histórica inmutable
  SELECT id, version, legal_content
  INTO v_curr_master
  FROM public.case_vault_documents
  WHERE case_id = p_case_id
    AND UPPER(title) = 'EXPEDIENTE_MAESTRO.MD'
    AND is_latest = TRUE
    AND status = 'current'
  FOR UPDATE;

  IF NULLIF(BTRIM(COALESCE(p_master_markdown, '')), '') IS NOT NULL THEN
    IF FOUND THEN
      IF v_curr_master.legal_content IS DISTINCT FROM p_master_markdown THEN
        v_doc_version := COALESCE(v_curr_master.version, 0) + 1;

        UPDATE public.case_vault_documents
        SET
          is_latest = FALSE,
          status = 'superseded',
          updated_at = v_now
        WHERE id = v_curr_master.id;

        INSERT INTO public.case_vault_documents (
          case_id, user_id, title, legal_content, physical_address, requirements,
          version, is_latest, status, origin, type, supersedes_document_id, created_at, updated_at
        )
        VALUES (
          p_case_id, p_user_id, 'EXPEDIENTE_MAESTRO.md', p_master_markdown,
          'Archivo Central del Expediente',
          ARRAY['version:' || v_doc_version::TEXT, 'status:current', 'origin:system_memory'],
          v_doc_version, TRUE, 'current', 'system_memory', 'text/markdown',
          v_curr_master.id, v_now, v_now
        )
        RETURNING id INTO v_vault_doc_id;
      ELSE
        v_doc_version := COALESCE(v_curr_master.version, 1);
        v_vault_doc_id := v_curr_master.id;
      END IF;
    ELSE
      SELECT COALESCE(MAX(version), 0) + 1 INTO v_doc_version
      FROM public.case_vault_documents
      WHERE case_id = p_case_id AND UPPER(title) = 'EXPEDIENTE_MAESTRO.MD';

      INSERT INTO public.case_vault_documents (
        case_id, user_id, title, legal_content, physical_address, requirements,
        version, is_latest, status, origin, type, supersedes_document_id, created_at, updated_at
      )
      VALUES (
        p_case_id, p_user_id, 'EXPEDIENTE_MAESTRO.md', p_master_markdown,
        'Archivo Central del Expediente',
        ARRAY['version:' || v_doc_version::TEXT, 'status:current', 'origin:system_memory'],
        v_doc_version, TRUE, 'current', 'system_memory', 'text/markdown',
        NULL, v_now, v_now
      )
      RETURNING id INTO v_vault_doc_id;
    END IF;
  ELSE
    v_doc_version := COALESCE(v_curr_master.version, 1);
    v_vault_doc_id := v_curr_master.id;
  END IF;

  -- 6. Sincronizar estado estructurado con versión documental autoritativa de BD e incrementar state_revision
  v_new_revision := v_case.state_revision + 1;
  v_effective_state := COALESCE(p_structured_state, (SELECT structured_state FROM public.legal_cases WHERE id = p_case_id));
  IF v_effective_state IS NOT NULL THEN
    v_effective_state := pg_catalog.jsonb_set(v_effective_state, '{master_markdown_version}', pg_catalog.to_jsonb(v_doc_version), true);
    IF v_effective_state ? 'master_markdown' THEN
      v_effective_state := pg_catalog.jsonb_set(v_effective_state, '{master_markdown,version}', pg_catalog.to_jsonb(v_doc_version), true);
    END IF;
  END IF;

  v_state_jur := COALESCE(
    NULLIF(NULLIF(BTRIM(COALESCE(p_state_jurisdiction, '')), ''), 'Por definir'),
    NULLIF(BTRIM(COALESCE(v_case.state_jurisdiction, '')), ''),
    'Por definir'
  );
  v_city_jur := COALESCE(
    NULLIF(NULLIF(BTRIM(COALESCE(p_city_jurisdiction, '')), ''), 'Por definir'),
    NULLIF(BTRIM(COALESCE(v_case.city_jurisdiction, '')), ''),
    'Por definir'
  );
  v_victim := COALESCE(
    NULLIF(BTRIM(COALESCE(p_victim_name, '')), ''),
    v_case.victim_name
  );

  UPDATE public.legal_cases
  SET
    structured_state = v_effective_state,
    state_jurisdiction = v_state_jur,
    city_jurisdiction = v_city_jur,
    victim_name = v_victim,
    state_revision = v_new_revision,
    updated_at = v_now
  WHERE id = p_case_id;

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'idempotent_hit', false,
    'user_message_id', v_user_msg_id,
    'assistant_message_id', v_assistant_msg_id,
    'vault_document_id', v_vault_doc_id,
    'state_revision', v_new_revision,
    'version', v_doc_version
  );
END;
$$;

REVOKE ALL ON FUNCTION public.persist_case_turn_v3(
  UUID, UUID, TEXT, BIGINT, TEXT, TEXT, TEXT[], JSONB, TEXT, TEXT, TEXT, TEXT
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.persist_case_turn_v3(
  UUID, UUID, TEXT, BIGINT, TEXT, TEXT, TEXT[], JSONB, TEXT, TEXT, TEXT, TEXT
) TO service_role;

-- ----------------------------------------------------------------------------
-- 7. RPC TRANSACCIONAL ATÓMICA PARA MUTACIONES JURÍDICAS NO-CHAT (V3)
-- ----------------------------------------------------------------------------
-- Usada por confirm-update, resolve-contradiction, close y master-memory/rebuild
-- para garantizar el mismo control optimista (state_revision) e historial inmutable.
CREATE OR REPLACE FUNCTION public.persist_case_state_update_v3(
  p_case_id UUID,
  p_user_id UUID,
  p_expected_revision BIGINT,
  p_structured_state JSONB DEFAULT NULL,
  p_state_jurisdiction TEXT DEFAULT NULL,
  p_city_jurisdiction TEXT DEFAULT NULL,
  p_victim_name TEXT DEFAULT NULL,
  p_target_status TEXT DEFAULT NULL,
  p_closed_at TIMESTAMPTZ DEFAULT NULL,
  p_master_markdown TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_case RECORD;
  v_curr_master RECORD;
  v_vault_doc_id UUID;
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  v_state_jur TEXT;
  v_city_jur TEXT;
  v_victim TEXT;
  v_status TEXT;
  v_closed TIMESTAMPTZ;
  v_doc_version INTEGER := 1;
  v_new_revision BIGINT;
  v_effective_state JSONB;
BEGIN
  IF NOT public.is_privileged_db_role() THEN
    RAISE EXCEPTION 'FORBIDDEN: persist_case_state_update_v3 solo puede ejecutarse desde backend autorizado.'
      USING ERRCODE = '42501';
  END IF;

  IF p_case_id IS NULL OR p_user_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENT: p_case_id y p_user_id son obligatorios.'
      USING ERRCODE = '22023';
  END IF;

  SELECT id, user_id, status, closed_at, state_jurisdiction, city_jurisdiction, victim_name, structured_state, state_revision
  INTO v_case
  FROM public.legal_cases
  WHERE id = p_case_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'CASE_NOT_FOUND: Expediente % no existe.', p_case_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_case.user_id IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'FORBIDDEN: El expediente % no pertenece al usuario %.', p_case_id, p_user_id
      USING ERRCODE = '42501';
  END IF;

  IF v_case.status = 'closed' THEN
    RAISE EXCEPTION 'CASE_CLOSED: El expediente % está cerrado.', p_case_id
      USING ERRCODE = '42501';
  END IF;

  IF p_expected_revision IS NULL OR v_case.state_revision IS DISTINCT FROM p_expected_revision THEN
    RAISE EXCEPTION 'REVISION_CONFLICT: Expediente % modificado concurrentemente (esperada %, actual %).',
      p_case_id, p_expected_revision, v_case.state_revision
      USING ERRCODE = '40001';
  END IF;

  SELECT id, version, legal_content
  INTO v_curr_master
  FROM public.case_vault_documents
  WHERE case_id = p_case_id
    AND UPPER(title) = 'EXPEDIENTE_MAESTRO.MD'
    AND is_latest = TRUE
    AND status = 'current'
  FOR UPDATE;

  IF NULLIF(BTRIM(COALESCE(p_master_markdown, '')), '') IS NOT NULL THEN
    IF FOUND THEN
      IF v_curr_master.legal_content IS DISTINCT FROM p_master_markdown THEN
        v_doc_version := COALESCE(v_curr_master.version, 0) + 1;

        UPDATE public.case_vault_documents
        SET
          is_latest = FALSE,
          status = 'superseded',
          updated_at = v_now
        WHERE id = v_curr_master.id;

        INSERT INTO public.case_vault_documents (
          case_id, user_id, title, legal_content, physical_address, requirements,
          version, is_latest, status, origin, type, supersedes_document_id, created_at, updated_at
        )
        VALUES (
          p_case_id, p_user_id, 'EXPEDIENTE_MAESTRO.md', p_master_markdown,
          'Archivo Central del Expediente',
          ARRAY['version:' || v_doc_version::TEXT, 'status:current', 'origin:system_memory'],
          v_doc_version, TRUE, 'current', 'system_memory', 'text/markdown',
          v_curr_master.id, v_now, v_now
        )
        RETURNING id INTO v_vault_doc_id;
      ELSE
        v_doc_version := COALESCE(v_curr_master.version, 1);
        v_vault_doc_id := v_curr_master.id;
      END IF;
    ELSE
      SELECT COALESCE(MAX(version), 0) + 1 INTO v_doc_version
      FROM public.case_vault_documents
      WHERE case_id = p_case_id AND UPPER(title) = 'EXPEDIENTE_MAESTRO.MD';

      INSERT INTO public.case_vault_documents (
        case_id, user_id, title, legal_content, physical_address, requirements,
        version, is_latest, status, origin, type, supersedes_document_id, created_at, updated_at
      )
      VALUES (
        p_case_id, p_user_id, 'EXPEDIENTE_MAESTRO.md', p_master_markdown,
        'Archivo Central del Expediente',
        ARRAY['version:' || v_doc_version::TEXT, 'status:current', 'origin:system_memory'],
        v_doc_version, TRUE, 'current', 'system_memory', 'text/markdown',
        NULL, v_now, v_now
      )
      RETURNING id INTO v_vault_doc_id;
    END IF;
  ELSE
    v_doc_version := COALESCE(v_curr_master.version, 1);
    v_vault_doc_id := v_curr_master.id;
  END IF;

  v_new_revision := v_case.state_revision + 1;
  v_effective_state := COALESCE(p_structured_state, v_case.structured_state);
  IF v_effective_state IS NOT NULL THEN
    v_effective_state := pg_catalog.jsonb_set(v_effective_state, '{master_markdown_version}', pg_catalog.to_jsonb(v_doc_version), true);
    IF v_effective_state ? 'master_markdown' THEN
      v_effective_state := pg_catalog.jsonb_set(v_effective_state, '{master_markdown,version}', pg_catalog.to_jsonb(v_doc_version), true);
    END IF;
  END IF;

  v_state_jur := COALESCE(
    NULLIF(NULLIF(BTRIM(COALESCE(p_state_jurisdiction, '')), ''), 'Por definir'),
    NULLIF(BTRIM(COALESCE(v_case.state_jurisdiction, '')), ''),
    'Por definir'
  );
  v_city_jur := COALESCE(
    NULLIF(NULLIF(BTRIM(COALESCE(p_city_jurisdiction, '')), ''), 'Por definir'),
    NULLIF(BTRIM(COALESCE(v_case.city_jurisdiction, '')), ''),
    'Por definir'
  );
  v_victim := COALESCE(
    NULLIF(BTRIM(COALESCE(p_victim_name, '')), ''),
    v_case.victim_name
  );
  v_status := COALESCE(NULLIF(BTRIM(COALESCE(p_target_status, '')), ''), v_case.status);
  v_closed := CASE WHEN v_status = 'closed' THEN COALESCE(p_closed_at, v_now) ELSE v_case.closed_at END;

  UPDATE public.legal_cases
  SET
    structured_state = v_effective_state,
    state_jurisdiction = v_state_jur,
    city_jurisdiction = v_city_jur,
    victim_name = v_victim,
    status = v_status,
    closed_at = v_closed,
    state_revision = v_new_revision,
    updated_at = v_now
  WHERE id = p_case_id;

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'case_id', p_case_id,
    'status', v_status,
    'closed_at', v_closed,
    'vault_document_id', v_vault_doc_id,
    'state_revision', v_new_revision,
    'version', v_doc_version,
    'structured_state', v_effective_state
  );
END;
$$;

REVOKE ALL ON FUNCTION public.persist_case_state_update_v3(
  UUID, UUID, BIGINT, JSONB, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.persist_case_state_update_v3(
  UUID, UUID, BIGINT, JSONB, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT
) TO service_role;

COMMIT;

-- ============================================================================
-- CONSULTAS DE VERIFICACIÓN POST-MIGRACIÓN (EJECUTAR DESPUÉS DE COMMIT)
-- ============================================================================

-- 1) Verificar políticas RLS activas en las 5 tablas
SELECT tablename, policyname, roles, cmd, qual, with_check
FROM pg_catalog.pg_policies
WHERE schemaname = 'public'
  AND tablename IN ('profiles', 'orders', 'legal_cases', 'case_messages', 'case_vault_documents')
ORDER BY tablename, policyname;

-- 2) Verificar triggers de protección instalados
SELECT event_object_table AS table_name, trigger_name, action_timing, event_manipulation
FROM information_schema.triggers
WHERE event_object_schema = 'public'
  AND event_object_table IN ('profiles', 'legal_cases', 'case_vault_documents')
ORDER BY event_object_table, trigger_name;

-- 3) Verificar privilegios por tabla y rol (incluye verificación explícita de ausencia de PUBLIC)
SELECT table_name, grantee, privilege_type
FROM information_schema.role_table_grants
WHERE table_schema = 'public'
  AND table_name IN ('profiles', 'orders', 'legal_cases', 'case_messages', 'case_vault_documents')
  AND grantee IN ('PUBLIC', 'anon', 'authenticated', 'service_role')
ORDER BY table_name, grantee, privilege_type;

-- 4) Verificar privilegios por columna en profiles, legal_cases y case_vault_documents
SELECT table_name, column_name, grantee, privilege_type
FROM information_schema.column_privileges
WHERE table_schema = 'public'
  AND table_name IN ('profiles', 'legal_cases', 'case_vault_documents')
  AND grantee IN ('anon', 'authenticated')
ORDER BY table_name, column_name, grantee, privilege_type;

-- 5) Verificar columnas clave (incluyendo state_revision y tipos reales) e índices creados
SELECT table_name, column_name, data_type, is_nullable
FROM information_schema.columns
WHERE table_schema = 'public'
  AND (
    (table_name = 'case_messages' AND column_name IN ('sources', 'turn_id'))
    OR (table_name = 'legal_cases' AND column_name IN ('state_jurisdiction', 'city_jurisdiction', 'structured_state', 'state_revision'))
    OR (table_name = 'orders' AND column_name = 'amount_total')
    OR (table_name = 'profiles' AND column_name IN ('has_active_access', 'role', 'stripe_customer_id'))
    OR (table_name = 'case_vault_documents' AND column_name IN ('updated_at', 'origin', 'version', 'supersedes_document_id', 'is_latest'))
  )
ORDER BY table_name, column_name;

SELECT tablename, indexname, indexdef
FROM pg_catalog.pg_indexes
WHERE schemaname = 'public'
  AND tablename IN ('case_messages', 'case_vault_documents', 'legal_cases', 'orders', 'profiles')
ORDER BY tablename, indexname;

-- 6) Verificar privilegios efectivos de ejecución sobre funciones privilegiadas
--    Inspecciona directamente pg_proc.proacl (grantee = 0 representa el pseudorol PUBLIC en PostgreSQL)
SELECT
  p.proname,
  (p.proacl IS NULL OR EXISTS (
    SELECT 1 FROM pg_catalog.aclexplode(p.proacl) a
    WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
  )) AS public_pseudo_role_can_execute,
  pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_can_execute,
  pg_catalog.has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated_can_execute,
  pg_catalog.has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role_can_execute,
  p.prosecdef AS is_security_definer,
  p.proconfig AS function_config
FROM pg_catalog.pg_proc p
JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
    'persist_case_turn_v3',
    'persist_case_state_update_v3',
    'is_privileged_db_role',
    'is_canonical_empty_structured_state',
    'fn_protect_profiles_privileged_fields',
    'fn_protect_legal_cases_system_fields',
    'fn_protect_case_vault_documents_integrity'
  )
ORDER BY p.proname;
