#!/usr/bin/env bash
# Layer 2 Pulse Immutability: Provision least-privilege Postgres roles so neither
# `heartd` nor `plexus` owns `pulse.events` or can UPDATE/DELETE/TRUNCATE/DROP triggers.
#
# Usage:
#   sudo -u postgres ./scripts/provision-pulse-role.sh
# Optional env overrides:
#   PGDATABASE=vascular_test VASCULAR_PULSE_SCHEMA=pulse VASCULAR_WRITER_ROLE=vascular_writer VASCULAR_READER_ROLE=vascular_reader
set -euo pipefail

DB="${PGDATABASE:-vascular_test}"
SCHEMA="${VASCULAR_PULSE_SCHEMA:-pulse}"
WRITER="${VASCULAR_WRITER_ROLE:-vascular_writer}"
READER="${VASCULAR_READER_ROLE:-vascular_reader}"

if [[ ! "$SCHEMA" =~ ^[a-z][a-z0-9_]{0,62}$ ]]; then
  echo "invalid schema name: $SCHEMA" >&2
  exit 2
fi

psql -v ON_ERROR_STOP=1 -d "$DB" <<SQL
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${WRITER}') THEN
    CREATE ROLE "${WRITER}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${READER}') THEN
    CREATE ROLE "${READER}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END
\$\$;

GRANT CONNECT ON DATABASE "${DB}" TO "${WRITER}", "${READER}";
GRANT USAGE ON SCHEMA "${SCHEMA}" TO "${WRITER}", "${READER}";

-- pulse.events is strictly append-only for vascular_writer and read-only for vascular_reader.
REVOKE ALL ON TABLE "${SCHEMA}".events FROM "${WRITER}", "${READER}";
GRANT SELECT, INSERT ON TABLE "${SCHEMA}".events TO "${WRITER}";
GRANT SELECT ON TABLE "${SCHEMA}".events TO "${READER}";
GRANT USAGE, SELECT ON SEQUENCE "${SCHEMA}".events_id_seq TO "${WRITER}";

-- Operational state tables (non-immutable) remain writable by runtime services.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  "${SCHEMA}".runs,
  "${SCHEMA}".seats,
  "${SCHEMA}".artifacts,
  "${SCHEMA}".verdicts,
  "${SCHEMA}".seat_usage,
  "${SCHEMA}".task_snapshots,
  "${SCHEMA}".file_leases,
  "${SCHEMA}".projects,
  "${SCHEMA}".knowledge_chunks,
  "${SCHEMA}".eval_experiments
TO "${WRITER}", "${READER}";
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA "${SCHEMA}" TO "${WRITER}", "${READER}";
SQL

echo "Provisioned least-privilege roles '${WRITER}' (append-only events) and '${READER}' (read-only events) on ${DB}.${SCHEMA}."
echo "Verify: psql -d ${DB} -U ${WRITER} -c \"DELETE FROM ${SCHEMA}.events WHERE id = 1;\"  # must fail with permission denied"
