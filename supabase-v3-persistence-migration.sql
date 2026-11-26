-- ====================================================================
-- JUSTINO AI LEGAL // MIGRACIÓN V3: PERSISTENCIA, INTEGRIDAD Y CONTINUIDAD
-- ====================================================================
-- Este script es seguro, no destructivo e idempotente. Puede ejecutarse
-- en el Editor SQL de Supabase sin riesgo de pérdida de datos.

-- 1. Asegurar columna updated_at en case_vault_documents
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_name = 'case_vault_documents' AND column_name = 'updated_at'
    ) THEN
        ALTER TABLE public.case_vault_documents ADD COLUMN updated_at TIMESTAMPTZ DEFAULT NOW();
    END IF;
END $$;

-- 2. Asegurar columnas de metadatos en case_messages si no existen
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_name = 'case_messages' AND column_name = 'role'
    ) THEN
        ALTER TABLE public.case_messages ADD COLUMN role TEXT DEFAULT 'user';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_name = 'case_messages' AND column_name = 'content'
    ) THEN
        ALTER TABLE public.case_messages ADD COLUMN content TEXT DEFAULT '';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_name = 'case_messages' AND column_name = 'sources'
    ) THEN
        ALTER TABLE public.case_messages ADD COLUMN sources JSONB DEFAULT '[]'::jsonb;
    END IF;
END $$;

-- 3. Índices de Alto Rendimiento para Recuperación de Contexto Instantánea
CREATE INDEX IF NOT EXISTS idx_case_messages_case_created 
ON public.case_messages (case_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_case_messages_user_case 
ON public.case_messages (user_id, case_id);

CREATE INDEX IF NOT EXISTS idx_case_vault_master_memory 
ON public.case_vault_documents (case_id, title);

CREATE INDEX IF NOT EXISTS idx_legal_cases_user_lookup 
ON public.legal_cases (user_id, status, updated_at DESC);

-- 4. Seguridad en Nivel de Filas (RLS) Reforzada
ALTER TABLE public.case_messages ENABLE ROW LEVEL SECURITY;

-- Política de lectura de mensajes: El usuario solo puede leer mensajes de sus propios casos
DO $$
BEGIN
    DROP POLICY IF EXISTS "Users can view their own case messages" ON public.case_messages;
    CREATE POLICY "Users can view their own case messages" 
    ON public.case_messages FOR SELECT 
    USING (
        auth.uid() = user_id AND 
        EXISTS (
            SELECT 1 FROM public.legal_cases 
            WHERE legal_cases.id = case_messages.case_id 
            AND legal_cases.user_id = auth.uid()
        )
    );

    DROP POLICY IF EXISTS "Users can insert their own case messages" ON public.case_messages;
    CREATE POLICY "Users can insert their own case messages" 
    ON public.case_messages FOR INSERT 
    WITH CHECK (
        auth.uid() = user_id AND 
        EXISTS (
            SELECT 1 FROM public.legal_cases 
            WHERE legal_cases.id = case_messages.case_id 
            AND legal_cases.user_id = auth.uid()
        )
    );
END $$;
