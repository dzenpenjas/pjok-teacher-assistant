\set ON_ERROR_STOP on
begin;
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000c3', true);
set local role authenticated;
select public.pjok_push_mutation_group(
  's04-cursor-b',
  '[{"operationId":"s04-cursor-b:0","collectionName":"students","recordId":"cursor-b","operation":"create","expectedServerRevision":null,"payload":{"id":"cursor-b","name":"Synthetic B"}}]'::jsonb
);
commit;
