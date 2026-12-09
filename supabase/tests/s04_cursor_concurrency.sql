-- Optional inspection query after running s04_cursor_concurrency_ci.sh
-- against a disposable local Supabase database. The automated test validates
-- both independent sessions and exact adjacent cursor allocation.
select f.server_cursor,
       f.mutation_group_id,
       f.mutation_index,
       f.mutation_size,
       f.record_id,
       lag(f.server_cursor) over (order by f.server_cursor) as previous_cursor
  from public.pjok_change_feed f
  join public.pjok_workspaces w on w.id = f.workspace_id
 where w.owner_user_id = '00000000-0000-4000-8000-0000000000c3'
   and f.record_id in ('cursor-a', 'cursor-b')
 order by f.server_cursor;
