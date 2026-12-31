-- Stage 8A Phase 0 — Clinical Record & Follow-Up Foreign-Key Deletion Protection
-- Execution order: MUST execute AFTER 0001_initial_schema.sql, 0002_rls_and_role.sql, and 0003_portals_and_payments.sql as migration owner (`postgres`).
-- Preserves all existing rows, RLS policies, and `kdc_app` least-privilege grants while changing
-- `public.clinical_records.appointment_id` foreign key from `ON DELETE CASCADE` to `ON DELETE RESTRICT`.

BEGIN;

DO $$
DECLARE
  v_orphan_count INTEGER;
  v_fk RECORD;
BEGIN
  SELECT COUNT(*)
    INTO v_orphan_count
  FROM public.clinical_records c
  LEFT JOIN public.appointments a ON a.id = c.appointment_id
  WHERE a.id IS NULL;

  IF v_orphan_count > 0 THEN
    RAISE EXCEPTION
      'Cannot enforce ON DELETE RESTRICT on public.clinical_records: found % orphaned row(s) referencing missing appointments.',
      v_orphan_count;
  END IF;

  -- Drop any pre-existing FK constraint(s) on public.clinical_records(appointment_id)
  -- regardless of auto-generated name (typically `clinical_records_appointment_id_fkey`).
  FOR v_fk IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    JOIN pg_attribute att ON att.attrelid = rel.oid AND att.attnum = ANY(con.conkey)
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'clinical_records'
      AND con.contype = 'f'
      AND att.attname = 'appointment_id'
  LOOP
    EXECUTE format(
      'ALTER TABLE public.clinical_records DROP CONSTRAINT %I',
      v_fk.conname
    );
  END LOOP;
END
$$;

ALTER TABLE public.clinical_records
  ADD CONSTRAINT clinical_records_appointment_id_fkey
  FOREIGN KEY (appointment_id)
  REFERENCES public.appointments(id)
  ON DELETE RESTRICT;

-- Re-affirm RLS & least-privilege grants cleanly (no-op if already applied)
ALTER TABLE public.clinical_records ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE ON public.clinical_records TO kdc_app;

COMMIT;
