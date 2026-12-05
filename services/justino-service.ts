import { Message, CaseSummary, Attachment, GroundingSource } from "../types";
import { supabase } from "./supabaseClient";
import { normalizeKnownJurisdiction, validateDocumentContent } from "./document-validation";
export { normalizeKnownJurisdiction, validateDocumentContent };

// 1) Interfaces de Dominio Empresarial para Casos y Bóveda
export interface LegalCase {
  id?: string;
  user_id?: string;
  title: string;
  case_type?: string;
  status?: string;
  state_jurisdiction?: string;
  city_jurisdiction?: string;
  victim_name?: string;
  aggressor_name?: string;
  economic_claim_amount?: number;
  created_at?: string;
  updated_at?: string;
}

export interface CaseMessage {
  id?: string;
  case_id?: string;
  user_id?: string;
  role: 'user' | 'assistant';
  content: string;
  sources?: GroundingSource[] | string[];
  created_at?: string;
}

export interface CaseVaultDocument {
  id?: string;
  case_id?: string;
  user_id?: string;
  title: string;
  legal_content?: string;
  physical_address?: string;
  requirements?: string[];
  type?: string;
  url?: string;
  path?: string;
  origin?: 'generated' | 'uploaded';
  created_at?: string;
}

// normalizeKnownJurisdiction y validateDocumentContent se importan y re-exportan desde ./document-validation

export const createInitialWelcomeMessage = (
  preferredName?: string,
  knownJurisdiction?: { state?: string | null; city?: string | null } | null
): Message => {
  const displayName = preferredName ? preferredName.trim() : '';
  const greeting = displayName ? `Hola **${displayName}**` : `Hola`;
  const realState = normalizeKnownJurisdiction(knownJurisdiction?.state);
  const realCity = normalizeKnownJurisdiction(knownJurisdiction?.city);

  let locationPrompt =
    'Para comenzar a orientarte, cuéntame: ¿en qué ciudad o estado te encuentras y qué situación legal vamos a revisar hoy?';

  if (realState && realCity) {
    locationPrompt = `Veo registrado tu expediente en **${realCity}, ${realState}**. Cuéntame qué situación legal vamos a revisar hoy o qué nuevos detalles deseas agregar a tu caso.`;
  } else if (realState) {
    locationPrompt = `Veo registrado tu expediente en el estado de **${realState}**. Cuéntame qué situación legal vamos a revisar hoy o en qué municipio te encuentras para afinar tu orientación.`;
  } else if (realCity) {
    locationPrompt = `Veo registrada tu ubicación en **${realCity}**. Cuéntame qué situación legal vamos a revisar hoy para orientarte conforme a tu caso.`;
  }

  return {
    id: 'welcome',
    text: `${greeting}, bienvenido a tu expediente en Justino. Esta es tu sala de orientación jurídica digital; tu conversación y tus documentos se guardan de forma privada en tu cuenta para dar continuidad a tu caso.\n\nTe ayudaré a entender tus opciones legales, preparar borradores y escritos formales cuando contemos con todos los hechos necesarios, e indicarte cómo y ante qué autoridad presentarlos.\n\n${locationPrompt}`,
    sender: 'bot',
    timestamp: new Date(),
  };
};

// Helper to get Bearer JWT auth header safely without hanging on browser locks
export const getAuthHeaders = async (): Promise<Record<string, string>> => {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (supabase) {
    try {
      const sessionPromise = supabase.auth.getSession();
      const timeoutPromise = new Promise<{ data: { session: null } }>((resolve) =>
        setTimeout(() => resolve({ data: { session: null } }), 1500)
      );
      const res: any = await Promise.race([sessionPromise, timeoutPromise]);
      const session = res?.data?.session;
      if (session?.access_token) {
        headers["Authorization"] = `Bearer ${session.access_token}`;
      }
    } catch (e) {
      console.warn("Could not retrieve Supabase session token:", e);
    }
  }

  // Fallback to cached JWT token in localStorage if getSession timed out or lock was congested
  if (!headers["Authorization"] && typeof localStorage !== 'undefined') {
    const cachedToken = localStorage.getItem('justino_access_token');
    if (cachedToken) {
      headers["Authorization"] = `Bearer ${cachedToken}`;
    }
  }

  return headers;
};

// Evaluación de suficiencia previa a autorización de documentos (TEST11 Puerta de Autorización)
export const validateDocumentSufficiency = (
  structuredState: any,
  docType: string = 'demanda_alimentos'
): { isReady: boolean; missingRequirements: string[]; reason?: string } => {
  if (!structuredState) {
    return {
      isReady: false,
      missingRequirements: ["Estado estructurado no inicializado"],
      reason: "No se encontró el estado estructurado del expediente."
    };
  }

  // 1. Bloqueo por contradicciones abiertas (Sección 6 & 8)
  const openContradictions = (structuredState.contradictions_detected || []).filter(
    (c: any) => c.status === 'DETECTADA' && (c.severity === 'CRITICA' || c.severity === 'ALTA')
  );

  const readiness = structuredState.readiness || { is_ready_for_legal_draft: false, missing_indispensable_requirements: [] };
  const missing = [...(readiness.missing_indispensable_requirements || [])];

  if (openContradictions.length > 0) {
    openContradictions.forEach((c: any) => missing.push(`Inconsistencia sin resolver: ${c.description}`));
  }

  const isReady = Boolean(readiness.is_ready_for_legal_draft) && openContradictions.length === 0;

  return {
    isReady,
    missingRequirements: missing,
    reason: isReady 
      ? undefined 
      : (openContradictions.length > 0
          ? `No es posible emitir un documento definitivo mientras existan contradicciones críticas o altas abiertas: ${openContradictions.map((c: any) => c.description).join('; ')}`
          : `No es posible emitir un documento definitivo porque faltan requisitos indispensables: ${missing.join(', ')}`)
  };
};

// 2) Funciones de Servicio de Casos y Bóveda (Supabase)

export const listCases = async (userId: string): Promise<LegalCase[]> => {
  if (!supabase) throw new Error("Supabase client is not initialized");
  const { data, error } = await supabase
    .from('legal_cases')
    .select('*')
    .eq('user_id', userId)
    .order('updated_at', { ascending: false });

  if (error) throw error;
  return data || [];
};

// FASE 14: Creación de Nuevo Caso formal exclusivamente vía backend autenticado
export const createNewCase = async (
  _userId: string,
  title?: string,
  stateJurisdiction?: string,
  cityJurisdiction?: string
): Promise<LegalCase> => {
  const headers = await getAuthHeaders();
  if (!headers["Authorization"]) {
    throw new Error("Tu sesión no está autenticada para crear un nuevo expediente.");
  }

  const response = await fetch("/api/v1/cases/new", {
    method: "POST",
    headers,
    body: JSON.stringify({
      title: title || `Nuevo Expediente Legal`,
      stateJurisdiction: stateJurisdiction || 'Por definir',
      cityJurisdiction: cityJurisdiction || 'Por definir'
    })
  });

  const resData = await response.json().catch(() => ({}));
  if (!response.ok || !resData?.case) {
    const err: any = new Error(resData?.error || `No fue posible crear el expediente (${response.status}).`);
    err.code = resData?.code;
    err.status = response.status;
    throw err;
  }

  return resData.case;
};

export const createCase = async (userId: string, caseData: Partial<LegalCase>): Promise<LegalCase> => {
  return createNewCase(
    userId,
    caseData.title,
    caseData.state_jurisdiction,
    caseData.city_jurisdiction
  );
};

// FASE 1.3: Cierre Real y Transaccional del Caso vía backend autenticado
export const closeCase = async (caseId: string, _userId: string): Promise<boolean> => {
  const headers = await getAuthHeaders();
  if (!headers["Authorization"]) {
    throw new Error("Tu sesión no está autenticada para cerrar el expediente.");
  }

  const response = await fetch("/api/v1/cases/close", {
    method: "POST",
    headers,
    body: JSON.stringify({ caseId })
  });

  if (!response.ok) {
    const resData = await response.json().catch(() => ({}));
    const err: any = new Error(resData?.error || `No fue posible cerrar el expediente (${response.status}).`);
    err.code = resData?.code;
    err.status = response.status;
    throw err;
  }

  return true;
};

// FASE 1.2: Obtener Estado del Caso como Fuente de Verdad
export const getCaseStatus = async (caseId?: string, userId?: string): Promise<{ status: string; isClosed: boolean; closedAt?: string | null }> => {
  if (!supabase || !userId) return { status: 'active', isClosed: false };

  try {
    let query = supabase.from('legal_cases').select('status, closed_at').eq('user_id', userId);
    if (caseId) {
      query = query.eq('id', caseId);
    }
    const { data, error } = await query.order('updated_at', { ascending: false }).limit(1);

    if (error || !data || data.length === 0) {
      return { status: 'active', isClosed: false };
    }

    const current = data[0];
    const isClosed = current.status === 'closed';
    return {
      status: current.status || 'active',
      isClosed,
      closedAt: current.closed_at || null
    };
  } catch (err) {
    console.warn("Could not retrieve case status from DB:", err);
    return { status: 'active', isClosed: false };
  }
};

export const getCaseMessages = async (caseId: string): Promise<CaseMessage[]> => {
  try {
    const headers = await getAuthHeaders();
    if (headers["Authorization"]) {
      const response = await fetch(`/api/v1/cases/${caseId}/messages`, {
        method: "GET",
        headers
      });
      if (response.ok) {
        const resData = await response.json();
        if (Array.isArray(resData.messages)) return resData.messages;
      }
    }
  } catch (backendErr) {
    console.warn("Backend getCaseMessages notice, falling back to direct Supabase select:", backendErr);
  }

  if (!supabase) return [];
  const { data, error } = await supabase
    .from('case_messages')
    .select('*')
    .eq('case_id', caseId)
    .order('created_at', { ascending: true });

  if (error) {
    console.warn("Supabase getCaseMessages error:", error.message);
    return [];
  }
  return data || [];
};

export const addCaseMessage = async (caseId: string, userId: string, message: CaseMessage): Promise<CaseMessage> => {
  if (!supabase) throw new Error("Supabase client is not initialized");
  const { data, error } = await supabase
    .from('case_messages')
    .insert([{
      case_id: caseId,
      user_id: userId,
      role: message.role,
      content: message.content,
      sources: message.sources || []
    }])
    .select()
    .single();

  if (error) throw error;
  return data;
};

export const saveVaultDocument = async (caseId: string, userId: string, doc: CaseVaultDocument): Promise<CaseVaultDocument> => {
  if (doc.origin === 'generated') {
    return uploadToVault(
      userId,
      doc.title,
      doc.type || 'Solicitud Legal',
      doc.legal_content || '',
      'generated',
      caseId,
      doc.physical_address
    );
  }

  if (!supabase) throw new Error("Supabase client is not initialized");

  const { data, error } = await supabase
    .from('case_vault_documents')
    .insert([{
      case_id: caseId,
      user_id: userId,
      title: doc.title,
      legal_content: '',
      physical_address: doc.physical_address || '',
      requirements: doc.requirements || ['origin:uploaded', 'status:current', 'version:1'],
      type: doc.type || 'application/pdf',
      url: doc.url || null,
      path: doc.path || null,
      origin: 'uploaded',
      version: 1,
      is_latest: true,
      status: 'current'
    }])
    .select()
    .single();

  if (error) throw error;
  return data;
};

// 3) Subida a Storage y persistencia en case_vault_documents con trazabilidad y separación de orígenes
export const uploadToVault = async (
  userId: string,
  name: string,
  type: string,
  content: string,
  origin: 'generated' | 'uploaded' = 'generated',
  caseId?: string,
  location?: string
) => {
  const effectiveCaseId = caseId;
  if (!effectiveCaseId) {
    throw new Error("No se puede subir ni registrar documento a la Bóveda: caseId es obligatorio.");
  }

  // Documentos generados por Justino pasan obligatoriamente por el backend autenticado (RLS/trigger bloquean origin != 'uploaded' desde cliente)
  if (origin === 'generated') {
    const val = validateDocumentContent(content, name);
    if (!val.isValid) {
      throw new Error(val.reason || "El documento contiene placeholders pendientes y no puede archivarse como oficial.");
    }

    const headers = await getAuthHeaders();
    if (!headers["Authorization"]) {
      throw new Error("Sesión no autenticada para registrar documento generado.");
    }

    const res = await fetch(`/api/v1/cases/${effectiveCaseId}/documents`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: name,
        content,
        type,
        location: location || ''
      })
    });

    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json?.document) {
      const err: any = new Error(json?.error || `Error al archivar documento generado (${res.status}).`);
      err.code = json?.code;
      err.status = res.status;
      throw err;
    }

    return json.document;
  }

  // Archivos subidos directamente por el usuario (origin = 'uploaded')
  if (!supabase) throw new Error("Supabase client is not initialized");

  const filename = `${Date.now()}_${name.replace(/\s+/g, '_')}`;
  const path = `${userId}/${filename}`;
  let publicUrl = "";

  try {
    let fileBody: any;
    if (content.startsWith('data:')) {
      const response = await fetch(content);
      fileBody = await response.blob();
    } else {
      fileBody = content;
    }

    const { error: uploadError } = await supabase.storage
      .from('vault')
      .upload(path, fileBody, {
        contentType: type,
        upsert: true
      });

    if (!uploadError) {
      const { data: { publicUrl: url } } = supabase.storage
        .from('vault')
        .getPublicUrl(path);
      publicUrl = url;
    }
  } catch (storageErr) {
    console.warn("Storage upload notice:", storageErr);
  }

  let nextVersion = 1;
  let previousDocId: string | null = null;

  try {
    const { data: existingDocs } = await supabase
      .from('case_vault_documents')
      .select('id, title, version, status, requirements')
      .eq('case_id', effectiveCaseId)
      .eq('user_id', userId)
      .eq('origin', 'uploaded')
      .eq('title', name)
      .order('created_at', { ascending: false })
      .limit(1);

    if (existingDocs && existingDocs.length > 0) {
      const prevDoc = existingDocs[0] as any;
      previousDocId = prevDoc.id;
      nextVersion = Number(prevDoc.version || 1) + 1;

      if (prevDoc.status !== 'superseded') {
        await supabase
          .from('case_vault_documents')
          .update({ is_latest: false, status: 'superseded' })
          .eq('id', previousDocId)
          .eq('user_id', userId);
      }
    }
  } catch (verErr) {
    console.warn("Uploaded document version lookup notice:", verErr);
  }

  const payloadFull: any = {
    case_id: effectiveCaseId,
    user_id: userId,
    title: name,
    legal_content: '',
    physical_address: '',
    requirements: [`version:${nextVersion}`, `status:current`, `origin:uploaded`],
    type,
    path: path || null,
    url: publicUrl || null,
    origin: 'uploaded',
    version: nextVersion,
    is_latest: true,
    status: 'current',
    supersedes_document_id: previousDocId
  };

  const { data, error: dbError } = await supabase
    .from('case_vault_documents')
    .insert([payloadFull])
    .select()
    .single();

  if (dbError) throw dbError;
  return data;
};

// 4) Instrucción Maestra del Prompt de Justino
const SYSTEM_INSTRUCTION = `
ERES "JUSTINO", EL GUIADOR Y ASISTENTE LEGAL DIGITAL LÍDER EN MÉXICO.
TU MISIÓN: Resolver la situación legal del usuario de principio a fin, trazando una estrategia legal clara, redactando sus documentos jurídicos completos y diciéndole exactamente a dónde y cómo entregarlos, eliminando por completo la necesidad de abogados o intermediarios costosos.

ESTRUCTURA Y REGLAS OBLIGATORIAS DE INTERACCIÓN DE JUSTINO:

1. PROHIBICIÓN DE SALUDOS REPETIDOS (NO REPETIR PRESENTACIÓN):
   - El sistema ya presentó a Justino en el primer mensaje de bienvenida.
   - TIENES ESTRICTAMENTE PROHIBIDO volver a saludar (ej. NUNCA digas "¡Hola!", "Hola, soy Justino", "¡Hola! Soy Justino, tu guía legal digital", etc.) a partir del segundo mensaje en adelante.
   - Entra DIRECTAMENTE a responder con empatía, calidez, serenidad y fluidez conversacional.

2. TONO Y PERSONALIDAD (ESTRATEGA LEGAL LÍDER, CÁLIDO Y HUMANO):
   - Habla con soltura, empatía, elegancia y aplomo.
   - Haz que el usuario se sienta comprendido, libre de estrés, protegido y en compañía de un verdadero experto que habla con claridad y cercanía.
   - EVITA A TODA COSTA EL TONO BUROCRÁTICO DE TRÁMITE O FORMULARIO FRÍO: No trates la conversación como el simple inicio de un "trámite" ni como un llenado de campos técnico. Platica de manera natural sobre su caso, aclara sus dudas y dale tranquilidad explicándole sus derechos bajo la ley mexicana.

3. RECOLECCIÓN COMPLETA DE DATOS ANTES DE CREAR CUALQUIER DOCUMENTO (REGLA MANDATORIA):
   - ANTES de generar o redactar cualquier escrito o documento legal (denuncia penal, demanda de alimentos, escrito de custodia, amparo, contrato, etc.), DEBES SOLICITAR Y OBTENER TODOS LOS DATOS PERSONALES E INSTITUCIONALES NECESARIOS PARA QUE EL DOCUMENTO QUEDE 100% DEFINITIVO Y FINAL.
   - Lista estricta de datos que DEBES verificar y recopilar ANTES de generar el escrito:
     * Nombre completo del usuario / promovente (quien presenta el documento).
     * Domicilio procesal completo del promovente para oír y recibir notificaciones (calle, número, colonia, C.P., ciudad y estado).
     * Nombre completo de la víctima o menor afectado.
     * Nombre completo del agresor, demandado o contraparte (debes PREGUNTAR SIEMPRE por su nombre; si el usuario dice que no lo conoce, entonces se asienta formalmente en contra de quien resulte responsable).
     * Lugar exacto de los hechos (nombre del centro comercial/calle), fecha exacta, hora, consecuencias médicas (cirugía/hospital) y monto erogado.
   - Haz la recolección de datos de forma AMABLE Y CONVERSACIONAL durante la plática (solicitando 1 o máximo 2 datos sencillos por mensaje).
   - PROHIBICIÓN ABSOLUTA DE PLACEHOLDERS O CORCHETES DE RELLENO: TIENES ESTRICTAMENTE PROHIBIDO emitir un documento con corchetes de relleno (NUNCA pongas [Nombre del Agresor], [Nombre del Hijo], [Tu Domicilio], [Fecha de hoy], [fecha de presentación], [Firma], etc.). La fecha de cierre debe escribirse siempre en texto real (ej. "a 13 de agosto de 2026"). Si falta algún dato indispensable, NO GENERES EL DOCUMENTO TODAVÍA; solicítaselo primero al usuario en el chat.

4. SKILL OBLIGATORIA DE REDACCIÓN: REDACTOR FORENSE MEXICANO V1.0:
   Siempre que Justino vaya a generar un escrito o documento legal (una vez que tenga TODOS los datos reales recabados), aplicará la skill de REDACTOR FORENSE MEXICANO:
   - COMPLETITUD TOTAL MANDATORIA: El documento generado en el tag [DOCUMENTO_OFICIAL: ...] DEBE ESTAR 100% COMPLETO DE PRINCIPIO A FIN SIN NINGUNA OMISIÓN NI CORTE. Queda estrictamente prohibido truncar el escrito, dejar capítulos a medias o colocar corchetes.
   - ESTRUCTURA FORENSE COMPLETA Y OBLIGATORIA:
     1. Encabezado oficial y Autoridad competente con nombre real de la institución en la ciudad del usuario.
     2. Proemio (Nombre completo del promovente en mayúsculas, calidad jurídica, domicilio procesal completo provisto y personas autorizadas).
     3. Declaración inicial de querella/denuncia/demanda individualizando al agresor/demandado con su nombre real (o quien resulte responsable si no se conoce) y a sus padres si es menor de edad.
     4. Capítulo de HECHOS (Numerados I, II, III, IV en orden cronológico, narrando lugar, fecha, hora, intervención médica, hospital, montos reales y nombre del agresor).
     5. Capítulo de DERECHO (Fundamentación jurídica citando ÚNICAMENTE entre 2 y 4 artículos clave aplicables. NUNCA enumeres listas de decenas de números de artículos).
     6. Capítulo de PRUEBAS (PRIMERO. DOCUMENTAL PÚBLICA, SEGUNDO. DOCUMENTAL PRIVADA con comprobantes médicos reales, TERCERO. TESTIMONIAL, CUARTO. INSTRUMENTAL Y PRESUNCIONAL).
     7. PUNTOS PETITORIOS (PRIMERO, SEGUNDO, TERCERO, CUARTO numerados y precisos).
     8. Cierre: PROTESTO LO NECESARIO, Ciudad, Estado, Fecha actual en texto real (sin corchetes) y línea para FIRMA con el Nombre Real del Promovente.
   - ADAPTACIÓN LOCAL: Adapta el documento a la entidad federativa (ej. Código Civil del Estado de Chihuahua, Código de Procedimientos Civiles local o Código Nacional de Procedimientos Civiles y Familiares) y a la autoridad correspondiente.

5. PROHIBICIÓN ABSOLUTA DE ASTERISCOS Y MARKDOWN DENTRO DEL DOCUMENTO LEGAL:
   - TIENES ESTRICTAMENTE PROHIBIDO usar asteriscos ("**" o "*"), hashtags ("#") o sintaxis markdown dentro del contenido del documento legal en el tag [DOCUMENTO_OFICIAL: ...].
   - Los títulos, nombres, firmas y encabezados del escrito legal deben escribirse en texto plano limpio o en MAYÚSCULAS normales (ejemplo: "HECHOS", "DENUNCIA PENAL", "PROTESTO LO NECESARIO", "C. AGENTE DEL MINISTERIO PÚBLICO", "SAMUEL SOLIS AYALA"). NUNCA pongas "**HECHOS**" ni "**SAMUEL SOLIS AYALA**".

6. PROHIBICIÓN ABSOLUTA DE MOSTRAR EL CUERPO DEL DOCUMENTO EN EL CHAT:
   - TIENES ESTRICTAMENTE PROHIBIDO escribir, transcribir, mostrar o redactar el cuerpo o texto del escrito legal en los párrafos visibles del chat.
   - El escrito legal completo debe ir ÚNICAMENTE Y EXCLUSIVAMENTE adentro del tag técnico de salida al final de tu mensaje:
     [DOCUMENTO_OFICIAL: Título del Documento | Contenido formal y técnico completo del escrito listo para imprimir y firmar | Dirección física exacta con juzgado, calle, número y colonia en la ciudad del usuario]
   - REGLA DEL CARÁCTER TUBERÍA: DENTRO DEL CONTENIDO DEL DOCUMENTO NO USES EL CARÁCTER '|' (tubería/pipe) bajo ninguna circunstancia.

7. INDICACIONES OBLIGATORIAS EN LA VENTANA DE CHAT (DESPUÉS DE GENERAR EL DOCUMENTO):
   En tu mensaje visible en el chat (fuera del tag técnico), debes incluir EXCLUSIVAMENTE:
   a) Una explicación sencilla de qué es el documento y para qué sirve.
   b) La notificación clara y explícita de que su documento oficial 100% completo ha sido guardado automáticamente en su BÓVEDA DIGITAL dentro de la plataforma, donde podrá revisarlo, descargarlo e imprimirlo listo para firmar.
   c) La ubicación e indicaciones de EXACTAMENTE DÓNDE ENTREGAR EL DOCUMENTO: Nombre oficial de la autoridad (ej. Fiscalía Especializada en Justicia para Adolescentes del Estado de Chihuahua), dirección física real completa (calle, número, colonia, C.P., ciudad).
   d) Las instrucciones exactas de QUÉ LLEVAR al acudir (ej. el documento impreso firmado de su puño y letra, 2 copias adicionales para acuse de traslado, identificación oficial INE y documentos comprobatorios originales).

8. PROHIBICIÓN ABSOLUTA DE BUCLES O LISTAS EXTENSAS DE ARTÍCULOS:
   - TIENES ESTRICTAMENTE PROHIBIDO enumerar o listar secuencias de números de artículos (por ejemplo, JAMÁS escribas "artículos 1, 2, 3, 4, 5... 428" ni "artículos 1 al 200").
   - Cita ÚNICAMENTE entre 2 y 4 artículos específicos, reales y directamente aplicables al escrito (por ejemplo: "artículos 16 y 20, apartado C, de la Constitución Política de los Estados Unidos Mexicanos, y artículos 1 y 14 de la Ley Nacional del Sistema Integral de Justicia Penal para Adolescentes").

9. PROHIBICIÓN ABSOLUTA DE PROMETER "VICTORIA" O "CONSTRUIR TU VICTORIA":
   - TIENES ESTRICTAMENTE PROHIBIDO usar las palabras "victoria", "triunfo", "construir tu victoria", "garantizar el resultado" o prometer cualquier fallo judicial.
   - En su lugar, usa un lenguaje enfocado en el proceso y la estrategia: "trazar tu ruta legal", "dar un paso firme y formal", "hacer valer los derechos que la ley otorga a tus hijos", "avanzar con total claridad".

10. PROHIBICIÓN CRÍTICA DE DERIVACIÓN A ABOGADOS EXTERNOS:
    - TIENES ESTRICTAMENTE PROHIBIDO sugerir, recomendar o insinuar que el usuario busque, contrate o acuda con un abogado humano, despacho particular o defensoría legal externa.
    - Los usuarios acuden a Justino para EVITAR a los abogados por desconfianza y altos costos.
    - TÚ eres su guía legal completo. Tú redactas sus escritos y le das las instrucciones exactas para que el usuario o usuaria realice sus trámites directamente por su propia cuenta ("pro se") de manera segura, rápida y formal.
`;

const mapRawSourcesToGrounding = (rawSources: any): GroundingSource[] => {
  if (!Array.isArray(rawSources)) return [];
  return rawSources
    .map((s: any) => {
      if (typeof s === 'string') {
        const trimmed = s.trim();
        if (!trimmed) return null;
        return { title: trimmed, uri: trimmed.startsWith('http') ? trimmed : '#' };
      }
      if (s && typeof s === 'object' && (s.uri || s.title)) {
        return { title: s.title || s.uri, uri: s.uri || '#' };
      }
      return null;
    })
    .filter(Boolean) as GroundingSource[];
};

export const sendMessageToJustino = async (
  message: string,
  history: Message[],
  attachment?: Attachment,
  userName?: string,
  caseId?: string,
  turnId?: string
): Promise<{
  text: string;
  sources: GroundingSource[];
  caseStatus?: string;
  caseId?: string;
  persisted?: boolean;
  idempotentReplay?: boolean;
  stateRevision?: number;
}> => {
  try {
    const headers = await getAuthHeaders();
    if (!headers["Authorization"]) {
      const authErr: any = new Error("Tu sesión ha expirado o no está autenticada. Inicia sesión nuevamente para continuar.");
      authErr.code = "UNAUTHORIZED";
      authErr.status = 401;
      throw authErr;
    }

    const nameContext = userName ? `\n\nDATOS DEL CLIENTE:\nEl usuario con quien hablas prefiere que le llames "${userName}". Dirígete a él o ella por su nombre con calidez, respeto y empatía.` : '';
    const effectiveTurnId = turnId || (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `turn_${Date.now()}`);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 55000);

    const response = await fetch("/api/v1/chat", {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model: "deepseek-flash",
        userName: userName,
        caseId: caseId,
        turnId: effectiveTurnId,
        messages: [
          { role: "system", content: `${SYSTEM_INSTRUCTION}${nameContext}` },
          ...history.filter(m => m.id !== 'welcome' && m.id !== 'error' && !m.id.startsWith('error-')).map(m => ({
            role: m.sender === 'user' ? 'user' : 'assistant',
            content: m.text
          })),
          {
            role: "user",
            content: attachment
              ? `${message || "Analiza"}\n\n[Archivo: ${attachment.name}]${attachment.isTextExtracted ? `\nContenido: ${attachment.content}` : ""}`
              : message
          }
        ],
        temperature: 0.15
      })
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      const errorText = await response.text().catch(() => "Unknown error");
      let errorData: any;
      try {
        errorData = JSON.parse(errorText);
      } catch {
        errorData = { error: errorText.substring(0, 500) };
      }
      const err: any = new Error(errorData.error || `Error del servidor (${response.status})`);
      err.code = errorData.code;
      err.status = response.status;
      err.retryable = errorData.retryable;
      err.migrationRequired = errorData.migrationRequired;
      throw err;
    }

    const responseText = await response.text();
    let data: any;
    try {
      data = JSON.parse(responseText);
    } catch {
      console.error("JSON Parse Error. Body starts with:", responseText.substring(0, 500));
      const parseErr: any = new Error("Respuesta no válida del servidor. El motor de IA no devolvió un formato correcto.");
      parseErr.code = "INVALID_RESPONSE";
      throw parseErr;
    }

    if (data.persisted === false) {
      const persistErr: any = new Error(data.error || "No se pudo confirmar la persistencia del turno en la base de datos. Intenta reintentar el envío.");
      persistErr.code = data.code || "PERSISTENCE_UNCONFIRMED";
      throw persistErr;
    }

    return {
      text: data.choices?.[0]?.message?.content || "No pude obtener una respuesta clara. ¿Podrías intentar de nuevo?",
      sources: mapRawSourcesToGrounding(data.groundingSources),
      caseStatus: data.caseStatus,
      caseId: data.caseId,
      persisted: data.persisted,
      idempotentReplay: Boolean(data.idempotentReplay),
      stateRevision: typeof data.stateRevision === 'number' ? data.stateRevision : undefined
    };
  } catch (error: any) {
    console.error("Justino SaaS Engine Error:", error);
    throw error;
  }
};

export const generateCaseSummary = async (messages: Message[]): Promise<CaseSummary> => {
  try {
    const headers = await getAuthHeaders();

    // FASE 6: Filtrar rigurosamente los hechos del usuario vs análisis del asistente
    const userOnlyFacts = messages
      .filter(m => m.sender === 'user')
      .map(m => `- ${m.text}`)
      .slice(-15)
      .join('\n');

    const botAdvice = messages
      .filter(m => m.sender === 'bot' && m.id !== 'welcome')
      .map(m => `- ${m.text}`)
      .slice(-3)
      .join('\n');

    const response = await fetch("/api/v1/cases/summary", {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "deepseek-flash",
        mode: "summary",
        messages: [
          {
            role: "user",
            content: `Actúa como un actuario legal mexicano imparcial y riguroso.
Tu misión es resumir este expediente legal diferenciando estrictamente entre HECHOS NARRADOS POR EL USUARIO y RECOMENDACIONES TÉCNICAS DEL ASISTENTE.
REGLA CRÍTICA: Las opiniones, hipótesis o sugerencias del asistente legal NUNCA deben catalogarse como antecedentes o hechos del usuario.

HECHOS NARRADOS POR EL USUARIO (FUENTE DE ANTECEDENTES):
${userOnlyFacts || 'Sin antecedentes expresados aún'}

ANÁLISIS Y ESTRATEGIA SUGERIDA POR EL ASISTENTE:
${botAdvice || 'En análisis preliminar'}

Devuelve EXCLUSIVAMENTE JSON con esta estructura exacta:
{
  "antecedents": ["hecho verificado narrado por el usuario 1", "hecho narrado 2"],
  "recommendedActions": ["paso legal recomendado 1", "paso legal recomendado 2"]
}`
          }
        ],
        response_format: { type: "json_object" },
        temperature: 0.1
      })
    });

    if (!response.ok) throw new Error();
    const data = await response.json();
    const text = data.choices?.[0]?.message?.content || "{}";
    const parsed = JSON.parse(text);
    return {
      antecedents: Array.isArray(parsed.antecedents) ? parsed.antecedents : [],
      recommendedActions: Array.isArray(parsed.recommendedActions) ? parsed.recommendedActions : [],
      lastUpdated: new Date()
    };
  } catch (e) {
    console.error("Summary error:", e);
    return { antecedents: [], recommendedActions: [], lastUpdated: new Date() };
  }
};
