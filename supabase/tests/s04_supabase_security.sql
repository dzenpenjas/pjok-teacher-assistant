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
  v_saw_restore boolean := false;
  v_group_first_cursor bigint;
  v_group_second_cursor bigint;
  v_group_id text;
  v_group_index integer;
  v_group_size integer;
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
         'pjok_applied_operations', 'pjok_mutation_groups', 'pjok_change_feed'
       )
       and (
         has_table_privilege('anon', c.oid, 'SELECT')
         or has_table_privilege('authenticated', c.oid, 'INSERT')
         or has_table_privilege('authenticated', c.oid, 'UPDATE')
         or has_table_privilege('authenticated', c.oid, 'DELETE')
       )
  )
     or exists (
       select 1
         from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public'
          and c.relname in (
            'pjok_workspaces', 'pjok_records', 'pjok_applied_operations',
            'pjok_mutation_groups', 'pjok_change_feed'
          )
          and (not c.relrowsecurity or not c.relforcerowsecurity)
     )
     or exists (
       select 1
         from pg_proc p
         join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public'
          and p.prosecdef
          and p.proname in (
            '_pjok_require_user', '_pjok_validate_record', '_pjok_apply_change',
            'pjok_initialize_workspace', 'pjok_workspace_status',
            'pjok_upload_initial', 'pjok_push_mutation_group', 'pjok_pull_changes'
          )
          and not (
            coalesce(p.proconfig, '{}'::text[])
            @> array['search_path=pg_catalog, auth']::text[]
          )
     )
     or has_function_privilege('anon', 'public.pjok_initialize_workspace()', 'EXECUTE')
     or has_function_privilege('anon', 'public.pjok_workspace_status()', 'EXECUTE')
     or has_function_privilege('anon', 'public.pjok_upload_initial(text,jsonb)', 'EXECUTE')
     or has_function_privilege('anon', 'public.pjok_push_mutation_group(text,jsonb)', 'EXECUTE')
     or has_function_privilege('anon', 'public.pjok_pull_changes(bigint,integer)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public._pjok_require_user()', 'EXECUTE')
     or has_function_privilege('authenticated', 'public._pjok_validate_record(text,text,jsonb,text)', 'EXECUTE')
     or has_function_privilege(
          'authenticated',
          'public._pjok_apply_change(uuid,text,text,jsonb,bigint,boolean,text,integer,integer,boolean)',
          'EXECUTE'
        )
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

  v_snapshot := jsonb_set(
    v_snapshot,
    '{students}',
    jsonb_build_array(
      jsonb_build_object('id', 'duplicate-id', 'name', 'First', 'photo', ''),
      jsonb_build_object('id', 'duplicate-id', 'name', 'Second', 'photo', '')
    )
  );
  begin
    perform public.pjok_upload_initial('s04-invalid-duplicate-a', v_snapshot);
    raise exception 'Initial upload accepted a duplicate collection ID.';
  exception when sqlstate '22023' then
    null;
  end;
  if (select current_server_cursor from public.pjok_workspaces where id = v_workspace_a) <> 0
     or exists (select 1 from public.pjok_records where workspace_id = v_workspace_a)
     or exists (
       select 1 from public.pjok_applied_operations
        where workspace_id = v_workspace_a and operation_id = 's04-invalid-duplicate-a'
     ) then
    raise exception 'Invalid duplicate snapshot changed the cursor, records, or operation ledger.';
  end if;

  v_snapshot := jsonb_set(
    v_snapshot,
    '{students}',
    jsonb_build_array(jsonb_build_object('id', 'shared-id', 'name', 'Synthetic A', 'photo', ''))
  );
  v_snapshot := jsonb_set(
    v_snapshot,
    '{studentReports}',
    jsonb_build_array(jsonb_build_object('name', 'Invalid late record'))
  );
  begin
    perform public.pjok_upload_initial('s04-invalid-late-a', v_snapshot);
    raise exception 'Initial upload accepted an invalid late collection entry.';
  exception when sqlstate '22023' then
    null;
  end;
  if (select current_server_cursor from public.pjok_workspaces where id = v_workspace_a) <> 0
     or exists (select 1 from public.pjok_records where workspace_id = v_workspace_a)
     or exists (
       select 1 from public.pjok_applied_operations
        where workspace_id = v_workspace_a and operation_id = 's04-invalid-late-a'
     ) then
    raise exception 'Invalid late snapshot changed the cursor, records, or operation ledger.';
  end if;
  v_snapshot := jsonb_set(v_snapshot, '{studentReports}', '[]'::jsonb);

  v_reply := public.pjok_upload_initial('s04-initial-a', v_snapshot);
  if v_reply ->> 'status' <> 'applied' or (v_reply ->> 'serverCursor')::bigint <> 3 then
    raise exception 'Initial upload did not atomically create the record and academic context.';
  end if;
  v_replay := public.pjok_upload_initial('s04-initial-a', v_snapshot);
  if v_replay <> v_reply
     or (select current_server_cursor from public.pjok_workspaces where id = v_workspace_a) <> 3
     or (select count(*) from public.pjok_change_feed
          where workspace_id = v_workspace_a and mutation_group_id = 's04-initial-a') <> 3 then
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
  if v_replay <> v_reply
     or (select current_server_cursor from public.pjok_workspaces where id = v_workspace_a) <> 4
     or (select count(*) from public.pjok_change_feed
          where workspace_id = v_workspace_a and mutation_group_id = 's04-update-a') <> 1 then
    raise exception 'Mutation group retry did not return the exact saved response.';
  end if;

  begin
    perform public.pjok_push_mutation_group(
      's04-update-a',
      jsonb_set(v_group, '{0,payload,name}', '"Changed request"'::jsonb)
    );
    raise exception using errcode = 'P9999', message = 'Mutation group ID was reused with a changed payload.';
  exception when sqlstate 'P0001' then
    null;
  end;
  begin
    perform public.pjok_push_mutation_group(
      's04-update-a',
      jsonb_set(v_group, '{0,operationId}', '"s04-update-a:changed"'::jsonb)
    );
    raise exception using errcode = 'P9999', message = 'Mutation group ID was reused with a changed operation ID.';
  exception when sqlstate 'P0001' then
    null;
  end;

  v_group := jsonb_build_array(
    jsonb_build_object(
      'operationId', 's04-page-group-a:0',
      'collectionName', 'students',
      'recordId', 'page-group-one',
      'operation', 'create',
      'expectedServerRevision', null,
      'payload', jsonb_build_object('id', 'page-group-one', 'name', 'Synthetic one')
    ),
    jsonb_build_object(
      'operationId', 's04-page-group-a:1',
      'collectionName', 'students',
      'recordId', 'page-group-two',
      'operation', 'create',
      'expectedServerRevision', null,
      'payload', jsonb_build_object('id', 'page-group-two', 'name', 'Synthetic two')
    )
  );
  v_reply := public.pjok_push_mutation_group('s04-page-group-a', v_group);
  if v_reply ->> 'status' <> 'applied' then
    raise exception 'Two-operation mutation group failed.';
  end if;
  v_replay := public.pjok_push_mutation_group('s04-page-group-a', v_group);
  if v_replay <> v_reply
     or (select current_server_cursor from public.pjok_workspaces where id = v_workspace_a) <> 6
     or (select count(*) from public.pjok_change_feed
          where workspace_id = v_workspace_a and mutation_group_id = 's04-page-group-a') <> 2 then
    raise exception 'Two-operation group retry did not return the exact saved response.';
  end if;
  begin
    perform public.pjok_push_mutation_group('s04-page-group-a', jsonb_build_array(v_group -> 0));
    raise exception using errcode = 'P9999', message = 'Partial mutation group replay was accepted.';
  exception when sqlstate 'P0001' then
    null;
  end;
  begin
    perform public.pjok_push_mutation_group(
      's04-page-group-a',
      v_group || jsonb_build_array(jsonb_build_object(
        'operationId', 's04-page-group-a:2',
        'collectionName', 'students',
        'recordId', 'page-group-three',
        'operation', 'create',
        'expectedServerRevision', null,
        'payload', jsonb_build_object('id', 'page-group-three', 'name', 'Synthetic three')
      ))
    );
    raise exception using errcode = 'P9999', message = 'Mutation group ID was reused with changed membership.';
  exception when sqlstate 'P0001' then
    null;
  end;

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
     or (select current_server_cursor from public.pjok_workspaces where id = v_workspace_a) <> 6 then
    raise exception 'Revision conflict partially applied a mutation group.';
  end if;
  v_replay := public.pjok_push_mutation_group('s04-atomic-a', v_group);
  if v_replay <> v_reply
     or (select current_server_cursor from public.pjok_workspaces where id = v_workspace_a) <> 6
     or (select count(*) from public.pjok_mutation_groups
          where workspace_id = v_workspace_a and mutation_group_id = 's04-atomic-a') <> 1 then
    raise exception 'Conflict replay did not return the exact saved group result.';
  end if;
  begin
    perform public.pjok_push_mutation_group(
      's04-atomic-a',
      jsonb_set(v_group, '{1,payload,name}', '"Changed conflict request"'::jsonb)
    );
    raise exception using errcode = 'P9999', message = 'Conflicted mutation group accepted changed content.';
  exception when sqlstate 'P0001' then
    null;
  end;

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

  v_group := jsonb_build_array(jsonb_build_object(
    'operationId', 's04-no-resurrect-a:0',
    'collectionName', 'students',
    'recordId', 'tombstone-target',
    'operation', 'create',
    'expectedServerRevision', null,
    'payload', jsonb_build_object('id', 'tombstone-target', 'name', 'Must not resurrect')
  ));
  v_reply := public.pjok_push_mutation_group('s04-no-resurrect-a', v_group);
  if v_reply ->> 'status' <> 'conflict'
     or (select current_server_cursor from public.pjok_workspaces where id = v_workspace_a) <> 8 then
    raise exception 'Ordinary create resurrected a tombstoned record.';
  end if;

  v_group := jsonb_build_array(jsonb_build_object(
    'operationId', 's04-restore-a:0',
    'collectionName', 'students',
    'recordId', 'tombstone-target',
    'operation', 'restore',
    'expectedServerRevision', 2,
    'payload', jsonb_build_object('id', 'tombstone-target', 'name', 'Synthetic restored')
  ));
  v_reply := public.pjok_push_mutation_group('s04-restore-a', v_group);
  if v_reply ->> 'status' <> 'applied'
     or (v_reply #>> '{results,0,serverRevision}')::bigint <> 3
     or not exists (
       select 1 from public.pjok_records
        where workspace_id = v_workspace_a
          and collection_name = 'students'
          and record_id = 'tombstone-target'
          and server_revision = 3
          and deleted_at is null
          and payload ->> 'name' = 'Synthetic restored'
     ) then
    raise exception 'Explicit tombstone restore did not preserve the ID and increment revision.';
  end if;

  v_group := jsonb_build_array(jsonb_build_object(
    'operationId', 's04-stale-restore-a:0',
    'collectionName', 'students',
    'recordId', 'tombstone-target',
    'operation', 'restore',
    'expectedServerRevision', 2,
    'payload', jsonb_build_object('id', 'tombstone-target', 'name', 'Stale restore')
  ));
  v_reply := public.pjok_push_mutation_group('s04-stale-restore-a', v_group);
  if v_reply ->> 'status' <> 'conflict'
     or (select current_server_cursor from public.pjok_workspaces where id = v_workspace_a) <> 9 then
    raise exception 'Stale tombstone restore did not conflict without writing.';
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
      v_group_id := v_change ->> 'mutationGroupId';
      v_group_index := (v_change ->> 'mutationIndex')::integer;
      v_group_size := (v_change ->> 'mutationSize')::integer;
      if v_group_id = 's04-page-group-a' then
        if v_group_size <> 2 then
          raise exception 'Feed omitted the mutation group size needed for page buffering.';
        elsif v_group_index = 1 then
          v_group_first_cursor := (v_change ->> 'serverCursor')::bigint;
        elsif v_group_index = 2 then
          v_group_second_cursor := (v_change ->> 'serverCursor')::bigint;
        else
          raise exception 'Feed returned an invalid mutation-group index.';
        end if;
      end if;
      if v_change ->> 'recordId' = 'tombstone-target'
         and v_change ->> 'deletedAt' is not null
         and v_change #>> '{payload,_tombstone}' = 'true' then
        v_saw_tombstone := true;
      end if;
      if v_change ->> 'recordId' = 'tombstone-target'
         and v_change ->> 'deletedAt' is null
         and v_change #>> '{payload,name}' = 'Synthetic restored' then
        v_saw_restore := true;
      end if;
    end loop;
  end loop;
  if not v_saw_tombstone
     or not v_saw_restore
     or v_group_first_cursor is null
     or v_group_second_cursor <> v_group_first_cursor + 1
     or v_cursor <> (public.pjok_workspace_status() ->> 'serverCursor')::bigint
     or v_page_count <> 9 then
    raise exception 'Incremental pull pagination missed feed entries, mutation-group boundaries, or tombstone history.';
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

  v_group := jsonb_build_array(jsonb_build_object(
    'operationId', 's04-unauthorized-restore-b:0',
    'collectionName', 'students',
    'recordId', 'tombstone-target',
    'operation', 'restore',
    'expectedServerRevision', 2,
    'payload', jsonb_build_object('id', 'tombstone-target', 'name', 'Unauthorized restore')
  ));
  v_reply := public.pjok_push_mutation_group('s04-unauthorized-restore-b', v_group);
  if v_reply ->> 'status' <> 'conflict' then
    raise exception 'Second account unexpectedly restored a record in another workspace.';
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
  if (select payload ->> 'name' from public.pjok_records
       where workspace_id = v_workspace_a and record_id = 'tombstone-target')
       <> 'Synthetic restored' then
    raise exception 'The second user changed the first user''s restored record.';
  end if;
end
$test$;

reset role;
rollback;

-- The CI workflow runs the two-connection cursor race in
-- s04_cursor_concurrency_ci.sh; one SQL connection cannot prove serialization.
