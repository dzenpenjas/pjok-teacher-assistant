-- Run only against a disposable local Supabase database.
-- All synthetic auth users, workspaces, records, and feed rows are rolled back.
begin;

insert into auth.users (
  id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) values
  ('00000000-0000-4000-8000-0000000000a1', 'authenticated', 'authenticated',
   's04-a@example.invalid', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('00000000-0000-4000-8000-0000000000b2', 'authenticated', 'authenticated',
   's04-b@example.invalid', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now())
on conflict (id) do nothing;

set local role authenticated;

do $test$
declare
  v_user_a constant uuid := '00000000-0000-4000-8000-0000000000a1';
  v_user_b constant uuid := '00000000-0000-4000-8000-0000000000b2';
  v_workspace_a uuid;
  v_workspace_b uuid;
  v_snapshot jsonb;
  v_reply jsonb;
  v_replay jsonb;
  v_group jsonb;
  v_cursor bigint;
  v_previous_cursor bigint := 0;
  v_page jsonb;
  v_changes jsonb := '[]'::jsonb;
  v_change jsonb;
  v_count integer;
  v_page_count integer := 0;
  v_saw_tombstone boolean := false;
begin
  perform set_config('request.jwt.claim.role', 'authenticated', true);
  perform set_config('request.jwt.claim.sub', v_user_a::text, true);

  if exists (
    select 1
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public'
       and c.relname in (
         'pjok_workspaces', 'pjok_records',
         'pjok_applied_operations', 'pjok_change_feed'
       )
       and (
         has_table_privilege('anon', c.oid, 'SELECT')
         or has_table_privilege('authenticated', c.oid, 'INSERT')
         or has_table_privilege('authenticated', c.oid, 'UPDATE')
         or has_table_privilege('authenticated', c.oid, 'DELETE')
       )
  )
     or has_function_privilege('anon', 'public.pjok_initialize_workspace()', 'EXECUTE')
     or has_function_privilege('anon', 'public.pjok_workspace_status()', 'EXECUTE')
     or has_function_privilege('anon', 'public.pjok_upload_initial(text,jsonb)', 'EXECUTE')
     or has_function_privilege('anon', 'public.pjok_push_mutation_group(text,jsonb)', 'EXECUTE')
     or has_function_privilege('anon', 'public.pjok_pull_changes(bigint,integer)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public._pjok_require_user()', 'EXECUTE')
     or has_function_privilege('authenticated', 'public._pjok_validate_record(text,text,jsonb,text)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public._pjok_apply_change(uuid,text,text,jsonb,bigint,boolean)', 'EXECUTE')
     or position('workspace' in pg_get_function_arguments(
          'public.pjok_push_mutation_group(text,jsonb)'::regprocedure
        )) > 0 then
    raise exception 'Anonymous access, direct mutation, or workspace-selecting RPC is still granted.';
  end if;

  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claims', '{}'::text, true);
  begin
    perform public.pjok_initialize_workspace();
    raise exception 'Anonymous request unexpectedly initialized a workspace.';
  exception when sqlstate '28000' then
    null;
  end;
  perform set_config('request.jwt.claim.sub', v_user_a::text, true);

  v_reply := public.pjok_initialize_workspace();
  v_workspace_a := (v_reply ->> 'workspaceId')::uuid;
  if v_reply ->> 'initialUploadRequired' <> 'true' then
    raise exception 'New workspace did not require explicit initial upload.';
  end if;

  v_snapshot := jsonb_build_object(
    'schemaVersion', 8,
    'activeAcademicYearId', null,
    'activeSemesterId', null,
    'schools', '[]'::jsonb,
    'academicYears', '[]'::jsonb,
    'semesters', '[]'::jsonb,
    'teachers', '[]'::jsonb,
    'classes', '[]'::jsonb,
    'students', jsonb_build_array(jsonb_build_object('id', 'shared-id', 'name', 'Synthetic A', 'photo', '')),
    'studentNotes', '[]'::jsonb,
    'studentTags', '[]'::jsonb,
    'sessions', '[]'::jsonb,
    'schedules', '[]'::jsonb,
    'attendanceRecords', '[]'::jsonb,
    'sessionActivities', '[]'::jsonb,
    'assessmentDefinitions', '[]'::jsonb,
    'assessmentSessions', '[]'::jsonb,
    'assessmentResults', '[]'::jsonb,
    'growthRecords', '[]'::jsonb,
    'studentObservations', '[]'::jsonb,
    'studentReports', '[]'::jsonb
  );
  v_reply := public.pjok_upload_initial('s04-initial-a', v_snapshot);
  if v_reply ->> 'status' <> 'applied' or (v_reply ->> 'serverCursor')::bigint <> 3 then
    raise exception 'Initial upload did not atomically create the record and academic context.';
  end if;
  v_replay := public.pjok_upload_initial('s04-initial-a', v_snapshot);
  if v_replay <> v_reply then
    raise exception 'Initial upload retry was not idempotent.';
  end if;

  if public.pjok_upload_initial('s04-initial-a-different', v_snapshot) ->> 'code'
     <> 'initial_upload_not_empty' then
    raise exception 'Initial upload overwrote a nonempty workspace.';
  end if;

  v_group := jsonb_build_array(jsonb_build_object(
    'operationId', 's04-update-a:0',
    'collectionName', 'students',
    'recordId', 'shared-id',
    'operation', 'update',
    'expectedServerRevision', 1,
    'payload', jsonb_build_object('id', 'shared-id', 'name', 'Synthetic A updated', 'photo', '')
  ));
  v_reply := public.pjok_push_mutation_group('s04-update-a', v_group);
  if v_reply ->> 'status' <> 'applied'
     or (v_reply #>> '{results,0,serverRevision}')::bigint <> 2
     or (v_reply #>> '{results,0,serverCursor}')::bigint <> 4 then
    raise exception 'Mutation did not increment the independent server revision and cursor.';
  end if;
  v_replay := public.pjok_push_mutation_group('s04-update-a', v_group);
  if v_replay ->> 'idempotentReplay' <> 'true'
     or v_replay #>> '{results,0,serverCursor}' <> v_reply #>> '{results,0,serverCursor}' then
    raise exception 'Mutation retry was not idempotent.';
  end if;

  v_group := jsonb_build_array(
    jsonb_build_object(
      'operationId', 's04-atomic-a:0',
      'collectionName', 'students',
      'recordId', 'shared-id',
      'operation', 'update',
      'expectedServerRevision', 1,
      'payload', jsonb_build_object('id', 'shared-id', 'name', 'Stale', 'photo', '')
    ),
    jsonb_build_object(
      'operationId', 's04-atomic-a:1',
      'collectionName', 'students',
      'recordId', 'must-not-exist',
      'operation', 'create',
      'expectedServerRevision', null,
      'payload', jsonb_build_object('id', 'must-not-exist', 'name', 'Synthetic')
    )
  );
  v_reply := public.pjok_push_mutation_group('s04-atomic-a', v_group);
  if v_reply ->> 'status' <> 'conflict'
     or (select count(*) from public.pjok_records
          where workspace_id = v_workspace_a and record_id = 'must-not-exist') <> 0
     or (select current_server_cursor from public.pjok_workspaces where id = v_workspace_a) <> 4 then
    raise exception 'Revision conflict partially applied a mutation group.';
  end if;

  v_group := jsonb_build_array(jsonb_build_object(
    'operationId', 's04-create-a:0',
    'collectionName', 'students',
    'recordId', 'tombstone-target',
    'operation', 'create',
    'expectedServerRevision', null,
    'payload', jsonb_build_object('id', 'tombstone-target', 'name', 'Synthetic')
  ));
  v_reply := public.pjok_push_mutation_group('s04-create-a', v_group);
  if v_reply ->> 'status' <> 'applied' then
    raise exception 'Synthetic record creation failed.';
  end if;

  v_group := jsonb_build_array(jsonb_build_object(
    'operationId', 's04-delete-a:0',
    'collectionName', 'students',
    'recordId', 'tombstone-target',
    'operation', 'delete',
    'expectedServerRevision', 1,
    'payload', jsonb_build_object('id', 'tombstone-target', '_tombstone', true, 'deletedAt', 'local-time')
  ));
  v_reply := public.pjok_push_mutation_group('s04-delete-a', v_group);
  if v_reply ->> 'status' <> 'applied'
     or not exists (
       select 1 from public.pjok_records
        where workspace_id = v_workspace_a
          and record_id = 'tombstone-target'
          and deleted_at is not null
          and payload ->> '_tombstone' = 'true'
     ) then
    raise exception 'Delete did not persist a tombstone.';
  end if;

  begin
    v_group := jsonb_build_array(jsonb_build_object(
      'operationId', 's04-photo-a:0',
      'collectionName', 'students',
      'recordId', 'shared-id',
      'operation', 'update',
      'expectedServerRevision', 2,
      'payload', jsonb_build_object('id', 'shared-id', 'name', 'No media', 'photo', 'data:image/png;base64,AAAA')
    ));
    perform public.pjok_push_mutation_group('s04-photo-a', v_group);
    raise exception 'Inline student photo unexpectedly entered the cloud payload.';
  exception when sqlstate '22023' then
    null;
  end;

  begin
    v_group := jsonb_build_array(jsonb_build_object(
      'operationId', 's04-secret-a:0',
      'collectionName', 'students',
      'recordId', 'secret-test',
      'operation', 'create',
      'expectedServerRevision', null,
      'payload', jsonb_build_object(
        'id', 'secret-test',
        'name', 'Synthetic',
        'access_token', 'synthetic-not-a-real-token',
        'geminiApiKey', 'synthetic-not-a-real-key'
      )
    ));
    perform public.pjok_push_mutation_group('s04-secret-a', v_group);
    raise exception 'Credential/device metadata unexpectedly entered a business record.';
  exception when sqlstate '22023' then
    null;
  end;

  begin
    v_group := jsonb_build_array(jsonb_build_object(
      'operationId', 's04-forged-owner-a:0',
      'collectionName', 'students',
      'recordId', 'forged-owner',
      'operation', 'create',
      'expectedServerRevision', null,
      'workspace_id', v_workspace_b,
      'owner_user_id', v_user_b,
      'payload', jsonb_build_object(
        'id', 'forged-owner',
        'name', 'Synthetic'
      )
    ));
    perform public.pjok_push_mutation_group('s04-forged-owner-a', v_group);
    raise exception 'Forged owner/workspace metadata unexpectedly entered a record.';
  exception when sqlstate '22023' then
    null;
  end;

  v_cursor := 0;
  loop
    v_page := public.pjok_pull_changes(v_cursor, 1);
    v_changes := v_changes || (v_page -> 'changes');
    v_count := jsonb_array_length(v_page -> 'changes');
    exit when v_count = 0;
    v_page_count := v_page_count + 1;
    v_cursor := (v_page ->> 'nextCursor')::bigint;
    if v_cursor <> v_previous_cursor + 1 then
      raise exception 'Incremental pagination skipped or repeated a cursor.';
    end if;
    v_previous_cursor := v_cursor;
    if v_page_count > 100 then
      raise exception 'Incremental pagination did not terminate.';
    end if;
    for v_change in select value from jsonb_array_elements(v_page -> 'changes')
    loop
      if v_change ->> 'recordId' = 'tombstone-target'
         and v_change ->> 'deletedAt' is not null
         and v_change #>> '{payload,_tombstone}' = 'true' then
        v_saw_tombstone := true;
      end if;
    end loop;
  end loop;
  if not v_saw_tombstone
     or v_cursor <> (public.pjok_workspace_status() ->> 'serverCursor')::bigint
     or v_page_count <> 6 then
    raise exception 'Incremental pull pagination missed feed entries or the tombstone.';
  end if;

  perform set_config('request.jwt.claim.sub', v_user_b::text, true);
  v_reply := public.pjok_initialize_workspace();
  v_workspace_b := (v_reply ->> 'workspaceId')::uuid;
  v_snapshot := jsonb_set(
    v_snapshot,
    '{students}',
    jsonb_build_array(jsonb_build_object('id', 'shared-id', 'name', 'Synthetic B', 'photo', ''))
  );
  v_reply := public.pjok_upload_initial('s04-initial-b', v_snapshot);
  if v_reply ->> 'status' <> 'applied' then
    raise exception 'Second synthetic user could not initialize an independent workspace.';
  end if;

  perform set_config('request.jwt.claim.sub', v_user_a::text, true);
  select count(*) into v_count
    from public.pjok_records
   where workspace_id = v_workspace_b;
  if v_count <> 0 then
    raise exception 'RLS exposed another user''s records.';
  end if;
  if (select payload ->> 'name' from public.pjok_records
       where workspace_id = v_workspace_a and record_id = 'shared-id') <> 'Synthetic A updated' then
    raise exception 'The first user''s record changed during second-user setup.';
  end if;
end
$test$;

reset role;
rollback;

-- Run s04_cursor_concurrency.sql separately for the manual two-session cursor
-- race check; a single-session SQL script cannot prove concurrent serialization.
