-- S7 (audit-decisions-r2) / PRODUCTOS-06 — «traducir la familia «Starter: General»
-- al español → «General» (con Características, Acabado, Notas, Reutilizable,
-- Peso) y dejarla como comodín. No tocar los productos que la usan.»
--
-- Data-only, idempotent relabel of the STARTER_V1 editorial family and its five
-- attributes (prisma/editorial-vocabulary-seed.data.ts), matched by stable
-- `code` (unique). Each row changes only while its label is still the shipped
-- English default, so a label customized since then is never overwritten and
-- a re-run (or a DB without the starter) updates 0 rows.
--
-- Untouched: ids, codes, types, bindings, product drafts and
-- publications — products keep the same family/definition ids and links.
-- No DDL, no deletes; row locks on at most 9 rows.

SET LOCAL lock_timeout = '5s';

UPDATE editorial_families SET label = 'General' WHERE code = 'starter.general' AND label = 'Starter: General';

UPDATE editorial_definitions SET label = 'Características' WHERE code = 'starter.features' AND label = 'Features';
UPDATE editorial_definitions SET label = 'Acabado' WHERE code = 'starter.finish' AND label = 'Finish';
UPDATE editorial_definitions SET label = 'Notas' WHERE code = 'starter.notes' AND label = 'Notes';
UPDATE editorial_definitions SET label = 'Reutilizable' WHERE code = 'starter.reusable' AND label = 'Reusable';
UPDATE editorial_definitions SET label = 'Peso' WHERE code = 'starter.weight' AND label = 'Weight';

-- FE 87a261b5 (owner: everything user-facing in Spanish): option and unit
-- labels, matched by parent definition code + stable option/unit code.
UPDATE editorial_options SET label = 'Mate' WHERE "definitionId" = (SELECT id FROM editorial_definitions WHERE code = 'starter.finish') AND code = 'matte' AND label = 'Matte';
UPDATE editorial_options SET label = 'Lavable' WHERE "definitionId" = (SELECT id FROM editorial_definitions WHERE code = 'starter.features') AND code = 'washable' AND label = 'Washable';
UPDATE editorial_units SET label = 'Kilogramos' WHERE "definitionId" = (SELECT id FROM editorial_definitions WHERE code = 'starter.weight') AND "unitCode" = 'kg' AND label = 'Kilograms';
