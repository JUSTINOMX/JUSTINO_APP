-- ====================================================================
-- JUSTINO AI LEGAL // MIGRACIÓN V3: PERSISTENCIA, INTEGRIDAD Y RLS
-- ====================================================================
-- Script transaccional, idempotente, no destructivo y compatible con
-- expedientes, mensajes y documentos existentes.
--
-- INSTRUCCIONES:
-- 1. Antes de ejecutar, corre la CONSULTA DE AUDITORÍA PREVIA (al final
--    o en una pestaña aparte) y guarda copia de las políticas actuales.
-- 2. Asegúrate de tener un respaldo real en Supabase (Dashboard ->
--    Database -> Backups o pg_dump).
-- 3. Ejecuta este bloque completo en Supabase -> SQL Editor.
-- ====================================================================

BEGIN;

-- --------------------------------------------------------------------
-- 1. COMPATIBILIDAD DE COLUMNAS (ADITIVO, NO DESTRUCTIVO)
-- --------------------------------------------------------------------

-- 1.1 Asegurar columnas base de memoria estructurada y cierre en legal_cases
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'legal_cases' AND column_name = 'closed_at'
    ) THEN
        ALTER TABLE public.legal_cases ADD COLUMN closed_at TIMESTAMPTZ;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'legal_cases' AND column_name = 'structured_state'
    ) THEN
        ALTER TABLE public.legal_cases ADD COLUMN structured_state JSONB DEFAULT '{}'::jsonb;
    END IF;
END $$;

-- 1.2 Asegurar columna updated_at en case_vault_documents preservando fechas previas
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'case_vault_documents' AND column_name = 'updated_at'
    ) THEN
        ALTER TABLE public.case_vault_documents ADD COLUMN updated_at TIMESTAMPTZ DEFAULT NOW();
        UPDATE public.case_vault_documents
        SET updated_at = COALESCE(created_at, NOW())
        WHERE updated_at IS NULL;
    END IF;
END $$;

-- 1.3 Asegurar columnas de metadatos en case_messages
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'case_messages' AND column_name = 'role'
    ) THEN
        ALTER TABLE public.case_messages ADD COLUMN role TEXT DEFAULT 'user';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'case_messages' AND column_name = 'content'
    ) THEN
        ALTER TABLE public.case_messages ADD COLUMN content TEXT DEFAULT '';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'case_messages' AND column_name = 'sources'
    ) THEN
        ALTER TABLE public.case_messages ADD COLUMN sources JSONB DEFAULT '[]'::jsonb;
    END IF;
END $$;

-- --------------------------------------------------------------------
-- 2. INTEGRIDAD REFERENCIAL (legal_cases <-> case_messages / vault)
-- --------------------------------------------------------------------

-- 2.1 FK segura en case_messages.case_id -> legal_cases.id
DO $$
DECLARE
    has_fk BOOLEAN;
    orphan_count BIGINT;
BEGIN
    SELECT EXISTS (
        SELECT 1
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(c.conkey)
        WHERE n.nspname = 'public'
          AND t.relname = 'case_messages'
          AND c.contype = 'f'
          AND a.attname = 'case_id'
    ) INTO has_fk;

    IF NOT has_fk THEN
        SELECT COUNT(*) INTO orphan_count
        FROM public.case_messages cm
        WHERE cm.case_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM public.legal_cases lc WHERE lc.id = cm.case_id);

        IF orphan_count = 0 THEN
            ALTER TABLE public.case_messages
                ADD CONSTRAINT fk_case_messages_case_id
                FOREIGN KEY (case_id) REFERENCES public.legal_cases(id) ON DELETE CASCADE;
        ELSE
            RAISE NOTICE 'Existen % registros huérfanos en case_messages; se crea FK NOT VALID para preservar datos históricos y validar nuevos registros.', orphan_count;
            ALTER TABLE public.case_messages
                ADD CONSTRAINT fk_case_messages_case_id
                FOREIGN KEY (case_id) REFERENCES public.legal_cases(id) ON DELETE CASCADE NOT VALID;
        END IF;
    END IF;
END $$;

-- 2.2 FK segura en case_vault_documents.case_id -> legal_cases.id
DO $$
DECLARE
    has_fk BOOLEAN;
    orphan_count BIGINT;
BEGIN
    SELECT EXISTS (
        SELECT 1
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(c.conkey)
        WHERE n.nspname = 'public'
          AND t.relname = 'case_vault_documents'
          AND c.contype = 'f'
          AND a.attname = 'case_id'
    ) INTO has_fk;

    IF NOT has_fk THEN
        SELECT COUNT(*) INTO orphan_count
        FROM public.case_vault_documents cv
        WHERE cv.case_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM public.legal_cases lc WHERE lc.id = cv.case_id);

        IF orphan_count = 0 THEN
            ALTER TABLE public.case_vault_documents
                ADD CONSTRAINT fk_case_vault_documents_case_id
                FOREIGN KEY (case_id) REFERENCES public.legal_cases(id) ON DELETE CASCADE;
        ELSE
            RAISE NOTICE 'Existen % registros huérfanos en case_vault_documents; se crea FK NOT VALID para preservar datos históricos y validar nuevos registros.', orphan_count;
            ALTER TABLE public.case_vault_documents
                ADD CONSTRAINT fk_case_vault_documents_case_id
                FOREIGN KEY (case_id) REFERENCES public.legal_cases(id) ON DELETE CASCADE NOT VALID;
        END IF;
    END IF;
END $$;

-- --------------------------------------------------------------------
-- 3. ÍNDICES DE RENDIMIENTO
-- --------------------------------------------------------------------

CREATE INDEX IF NOT EXISTS idx_case_messages_case_created
ON public.case_messages (case_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_case_messages_user_case
ON public.case_messages (user_id, case_id);

CREATE INDEX IF NOT EXISTS idx_case_vault_master_memory
ON public.case_vault_documents (case_id, title);

CREATE INDEX IF NOT EXISTS idx_case_vault_user_case
ON public.case_vault_documents (user_id, case_id);

CREATE INDEX IF NOT EXISTS idx_legal_cases_user_lookup
ON public.legal_cases (user_id, status, updated_at DESC);

-- --------------------------------------------------------------------
-- 4. ENDURECIMIENTO DE RLS (LIMPIEZA DE POLÍTICAS PERMISIVAS Y AISLAMIENTO)
-- --------------------------------------------------------------------
-- Nota: El rol service_role de Supabase omite RLS por diseño (BYPASSRLS),
-- por lo que no se crean políticas abiertas con USING (true).

ALTER TABLE public.legal_cases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.case_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.case_vault_documents ENABLE ROW LEVEL SECURITY;

-- 4.1 Eliminar TODAS las políticas previas en las 3 tablas dentro de la
--     misma transacción para erradicar cualquier política permisiva heredada
--     (p. ej. USING (true) o validación únicamente de user_id sin case_id).
DO $$
DECLARE
    pol RECORD;
BEGIN
    FOR pol IN
        SELECT tablename, policyname
        FROM pg_policies
        WHERE schemaname = 'public'
          AND tablename IN ('legal_cases', 'case_messages', 'case_vault_documents')
    LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', pol.policyname, pol.tablename);
    END LOOP;
END $$;

-- 4.2 Políticas estrictas para public.legal_cases (solo propietario autenticado)
CREATE POLICY "legal_cases_select_owner"
ON public.legal_cases FOR SELECT
TO authenticated
USING (auth.uid() = user_id);

CREATE POLICY "legal_cases_insert_owner"
ON public.legal_cases FOR INSERT
TO authenticated
WITH CHECK (auth.uid() = user_id);

CREATE POLICY "legal_cases_update_owner"
ON public.legal_cases FOR UPDATE
TO authenticated
USING (auth.uid() = user_id)
WITH CHECK (auth.uid() = user_id);

-- 4.3 Políticas estrictas para public.case_messages
--     Valida TANTO user_id como la propiedad real del case_id en legal_cases.
--     Sin UPDATE/DELETE desde cliente autenticado (trazabilidad inmutable).
CREATE POLICY "case_messages_select_case_owner"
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

CREATE POLICY "case_messages_insert_case_owner"
ON public.case_messages FOR INSERT
TO authenticated
WITH CHECK (
    auth.uid() = user_id
    AND EXISTS (
        SELECT 1 FROM public.legal_cases lc
        WHERE lc.id = case_messages.case_id
          AND lc.user_id = auth.uid()
    )
);

-- 4.4 Políticas estrictas para public.case_vault_documents
--     Valida TANTO user_id como la propiedad real del case_id en legal_cases.
--     Permite UPDATE solo al propietario para marcar versiones anteriores (superseded).
CREATE POLICY "case_vault_documents_select_case_owner"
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

CREATE POLICY "case_vault_documents_insert_case_owner"
ON public.case_vault_documents FOR INSERT
TO authenticated
WITH CHECK (
    auth.uid() = user_id
    AND EXISTS (
        SELECT 1 FROM public.legal_cases lc
        WHERE lc.id = case_vault_documents.case_id
          AND lc.user_id = auth.uid()
    )
);

CREATE POLICY "case_vault_documents_update_case_owner"
ON public.case_vault_documents FOR UPDATE
TO authenticated
USING (
    auth.uid() = user_id
    AND EXISTS (
        SELECT 1 FROM public.legal_cases lc
        WHERE lc.id = case_vault_documents.case_id
          AND lc.user_id = auth.uid()
    )
)
WITH CHECK (
    auth.uid() = user_id
    AND EXISTS (
        SELECT 1 FROM public.legal_cases lc
        WHERE lc.id = case_vault_documents.case_id
          AND lc.user_id = auth.uid()
    )
);

COMMIT;
