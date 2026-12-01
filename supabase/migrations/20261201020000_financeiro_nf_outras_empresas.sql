-- Nota fiscal para as demais empresas do Financeiro geral (a Edu segue com payment_invoices).
ALTER TABLE financial_entries
  ADD COLUMN IF NOT EXISTS nf_status TEXT CHECK (nf_status IN ('pendente','emitida','dispensada')),
  ADD COLUMN IF NOT EXISTS nf_number TEXT,
  ADD COLUMN IF NOT EXISTS nf_issued_at DATE,
  ADD COLUMN IF NOT EXISTS nf_url TEXT;

-- Entrada recebida pelo Asaas em empresa que não é a Edu nasce com nota pendente.
CREATE OR REPLACE FUNCTION fin_nf_default() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.type = 'entrada' AND NEW.status = 'pago' AND NEW.source = 'asaas'
     AND NEW.company_id IS DISTINCT FROM '00000000-0000-4000-8000-0000000000e1'::uuid AND NEW.nf_status IS NULL THEN
    NEW.nf_status := 'pendente';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_fin_nf_default ON financial_entries;
CREATE TRIGGER trg_fin_nf_default BEFORE INSERT OR UPDATE ON financial_entries FOR EACH ROW EXECUTE FUNCTION fin_nf_default();

UPDATE financial_entries SET nf_status = 'pendente'
 WHERE type='entrada' AND status='pago' AND source='asaas' AND nf_status IS NULL
   AND company_id <> '00000000-0000-4000-8000-0000000000e1';
