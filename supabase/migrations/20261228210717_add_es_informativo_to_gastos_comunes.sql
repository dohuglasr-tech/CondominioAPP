-- Agrega indicador es_informativo a public.gastos_comunes para gastos solo informativos
-- (visibles en recibos y transparencia del residente sin sumarse al total cobrable)
ALTER TABLE public.gastos_comunes
  ADD COLUMN IF NOT EXISTS es_informativo BOOLEAN NOT NULL DEFAULT false;

NOTIFY pgrst, 'reload schema';
