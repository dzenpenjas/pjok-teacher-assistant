\set ON_ERROR_STOP on
do $test$
declare
  v_count integer;
  v_min_cursor bigint;
  v_max_cursor bigint;
  v_workspace_cursor bigint;
begin
  select count(*), min(f.server_cursor), max(f.server_cursor), max(w.current_server_cursor)
    into v_count, v_min_cursor, v_max_cursor, v_workspace_cursor
    from public.pjok_change_feed f
    join public.pjok_workspaces w on w.id = f.workspace_id
   where w.owner_user_id = '00000000-0000-4000-8000-0000000000c3'
     and f.record_id in ('cursor-a', 'cursor-b');

  if v_count <> 2
     or v_min_cursor <> 3
     or v_max_cursor <> 4
     or v_workspace_cursor <> 4 then
    raise exception 'Concurrent workspace mutations lost, duplicated, or reordered server cursors.';
  end if;

  if (select count(distinct mutation_group_id)
        from public.pjok_change_feed f
        join public.pjok_workspaces w on w.id = f.workspace_id
       where w.owner_user_id = '00000000-0000-4000-8000-0000000000c3'
         and f.record_id in ('cursor-a', 'cursor-b')) <> 2 then
    raise exception 'Concurrent change feed lost mutation-group identities.';
  end if;
end
$test$;
