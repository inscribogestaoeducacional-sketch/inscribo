-- Nota fiscal avulsa para as demais empresas do Financeiro geral (a Edu segue com payment_invoices).
-- Quem decide quais entradas precisam de nota é o Super Admin; o sistema só lembra das pendentes.
ALTER TABLE financial_entries
  ADD COLUMN IF NOT EXISTS nf_status TEXT CHECK (nf_status IN ('pendente','emitida','dispensada')),
  ADD COLUMN IF NOT EXISTS nf_number TEXT,
  ADD COLUMN IF NOT EXISTS nf_issued_at DATE,
  ADD COLUMN IF NOT EXISTS nf_url TEXT;
CREATE INDEX IF NOT EXISTS financial_entries_nf_pendente_idx ON financial_entries (company_id) WHERE nf_status = 'pendente';
