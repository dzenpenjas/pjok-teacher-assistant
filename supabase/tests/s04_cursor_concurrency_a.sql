\set ON_ERROR_STOP on
begin;
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000c3', true);
select id
  from public.pjok_workspaces
 where owner_user_id = '00000000-0000-4000-8000-0000000000c3'
 for update;
select pg_sleep(3);
set local role authenticated;
select public.pjok_push_mutation_group(
  's04-cursor-a',
  '[{"operationId":"s04-cursor-a:0","collectionName":"students","recordId":"cursor-a","operation":"create","expectedServerRevision":null,"payload":{"id":"cursor-a","name":"Synthetic A"}}]'::jsonb
);
commit;
