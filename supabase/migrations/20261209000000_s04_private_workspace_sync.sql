-- S04 database contract for the V8 offline-first application.
-- Apply only after review in the intended Supabase project; no client sync is
-- implemented by this migration.

create table if not exists public.pjok_workspaces (
  id uuid primary key default gen_random_uuid(),
  owner_user_id uuid not null unique references auth.users(id) on delete cascade,
  schema_version integer not null default 8 check (schema_version = 8),
  current_server_cursor bigint not null default 0 check (current_server_cursor >= 0),
  initial_upload_completed boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.pjok_records (
  workspace_id uuid not null references public.pjok_workspaces(id) on delete cascade,
  collection_name text not null check (collection_name in (
    'schools', 'academicYears', 'semesters', 'teachers', 'classes', 'students',
    'studentNotes', 'studentTags', 'sessions', 'schedules', 'attendanceRecords',
    'sessionActivities', 'assessmentDefinitions', 'assessmentSessions',
    'assessmentResults', 'growthRecords', 'studentObservations', 'studentReports',
    'academicContext'
  )),
  record_id text not null check (length(btrim(record_id)) > 0),
  payload jsonb not null check (jsonb_typeof(payload) = 'object'),
  server_revision bigint not null check (server_revision > 0),
  last_change_cursor bigint not null check (last_change_cursor > 0),
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  server_updated_at timestamptz not null default now(),
  primary key (workspace_id, collection_name, record_id)
);

create index if not exists pjok_records_active_collection_idx
  on public.pjok_records (workspace_id, collection_name)
  where deleted_at is null;

create table if not exists public.pjok_applied_operations (
  workspace_id uuid not null references public.pjok_workspaces(id) on delete cascade,
  operation_id text not null check (length(btrim(operation_id)) > 0),
  mutation_group_id text,
  request_payload jsonb not null check (jsonb_typeof(request_payload) = 'object'),
  result_payload jsonb not null check (jsonb_typeof(result_payload) = 'object'),
  applied_at timestamptz not null default now(),
  primary key (workspace_id, operation_id)
);

create table if not exists public.pjok_mutation_groups (
  workspace_id uuid not null references public.pjok_workspaces(id) on delete cascade,
  mutation_group_id text not null check (length(btrim(mutation_group_id)) > 0),
  request_payload jsonb not null check (jsonb_typeof(request_payload) = 'object'),
  result_payload jsonb not null check (jsonb_typeof(result_payload) = 'object'),
  outcome text not null check (outcome in ('applied', 'conflict')),
  recorded_at timestamptz not null default now(),
  primary key (workspace_id, mutation_group_id)
);

create table if not exists public.pjok_change_feed (
  workspace_id uuid not null references public.pjok_workspaces(id) on delete cascade,
  server_cursor bigint not null check (server_cursor > 0),
  mutation_group_id text not null check (length(btrim(mutation_group_id)) > 0),
  mutation_index integer not null check (mutation_index > 0),
  mutation_size integer not null check (mutation_size > 0 and mutation_index <= mutation_size),
  collection_name text not null check (collection_name in (
    'schools', 'academicYears', 'semesters', 'teachers', 'classes', 'students',
    'studentNotes', 'studentTags', 'sessions', 'schedules', 'attendanceRecords',
    'sessionActivities', 'assessmentDefinitions', 'assessmentSessions',
    'assessmentResults', 'growthRecords', 'studentObservations', 'studentReports',
    'academicContext'
  )),
  record_id text not null check (length(btrim(record_id)) > 0),
  payload jsonb not null check (jsonb_typeof(payload) = 'object'),
  server_revision bigint not null check (server_revision > 0),
  deleted_at timestamptz,
  changed_at timestamptz not null default now(),
  primary key (workspace_id, server_cursor)
);

alter table public.pjok_workspaces enable row level security;
alter table public.pjok_records enable row level security;
alter table public.pjok_applied_operations enable row level security;
alter table public.pjok_mutation_groups enable row level security;
alter table public.pjok_change_feed enable row level security;

alter table public.pjok_workspaces force row level security;
alter table public.pjok_records force row level security;
alter table public.pjok_applied_operations force row level security;
alter table public.pjok_mutation_groups force row level security;
alter table public.pjok_change_feed force row level security;

drop policy if exists pjok_workspaces_owner_access on public.pjok_workspaces;
create policy pjok_workspaces_owner_access on public.pjok_workspaces
  for all to authenticated
  using (owner_user_id = (select auth.uid()))
  with check (owner_user_id = (select auth.uid()));

drop policy if exists pjok_records_owner_access on public.pjok_records;
create policy pjok_records_owner_access on public.pjok_records
  for all to authenticated
  using (exists (
    select 1 from public.pjok_workspaces w
    where w.id = workspace_id and w.owner_user_id = (select auth.uid())
  ))
  with check (exists (
    select 1 from public.pjok_workspaces w
    where w.id = workspace_id and w.owner_user_id = (select auth.uid())
  ));

drop policy if exists pjok_applied_operations_owner_access on public.pjok_applied_operations;
create policy pjok_applied_operations_owner_access on public.pjok_applied_operations
  for all to authenticated
  using (exists (
    select 1 from public.pjok_workspaces w
    where w.id = workspace_id and w.owner_user_id = (select auth.uid())
  ))
  with check (exists (
    select 1 from public.pjok_workspaces w
    where w.id = workspace_id and w.owner_user_id = (select auth.uid())
  ));

drop policy if exists pjok_mutation_groups_owner_access on public.pjok_mutation_groups;
create policy pjok_mutation_groups_owner_access on public.pjok_mutation_groups
  for all to authenticated
  using (exists (
    select 1 from public.pjok_workspaces w
    where w.id = workspace_id and w.owner_user_id = (select auth.uid())
  ))
  with check (exists (
    select 1 from public.pjok_workspaces w
    where w.id = workspace_id and w.owner_user_id = (select auth.uid())
  ));

drop policy if exists pjok_change_feed_owner_access on public.pjok_change_feed;
create policy pjok_change_feed_owner_access on public.pjok_change_feed
  for all to authenticated
  using (exists (
    select 1 from public.pjok_workspaces w
    where w.id = workspace_id and w.owner_user_id = (select auth.uid())
  ))
  with check (exists (
    select 1 from public.pjok_workspaces w
    where w.id = workspace_id and w.owner_user_id = (select auth.uid())
  ));

revoke all on table public.pjok_workspaces, public.pjok_records,
  public.pjok_applied_operations, public.pjok_mutation_groups, public.pjok_change_feed
  from public, anon, authenticated;
grant select on table public.pjok_workspaces, public.pjok_records,
  public.pjok_applied_operations, public.pjok_mutation_groups, public.pjok_change_feed to authenticated;

create or replace function public._pjok_require_user()
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, auth
as $function$
declare
  v_user_id uuid := auth.uid();
begin
  if v_user_id is null then
    raise exception using errcode = '28000', message = 'Authentication required.';
  end if;
  return v_user_id;
end
$function$;
revoke all on function public._pjok_require_user() from public, anon, authenticated;

create or replace function public._pjok_validate_record(
  p_collection text,
  p_record_id text,
  p_payload jsonb,
  p_operation text
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, auth
as $function$
declare
  v_photo text;
  v_sensitive_key boolean;
begin
  if p_collection not in (
    'schools', 'academicYears', 'semesters', 'teachers', 'classes', 'students',
    'studentNotes', 'studentTags', 'sessions', 'schedules', 'attendanceRecords',
    'sessionActivities', 'assessmentDefinitions', 'assessmentSessions',
    'assessmentResults', 'growthRecords', 'studentObservations', 'studentReports',
    'academicContext'
  ) then
    raise exception using errcode = '22023', message = 'Unsupported collection.';
  end if;
  if p_record_id is null or length(btrim(p_record_id)) = 0 then
    raise exception using errcode = '22023', message = 'Record ID must be a non-empty string.';
  end if;
  if jsonb_typeof(p_payload) is distinct from 'object' then
    raise exception using errcode = '22023', message = 'Record payload must be a JSON object.';
  end if;

  if p_collection = 'academicContext' then
    if p_record_id not in ('activeAcademicYearId', 'activeSemesterId')
       or (select count(*) from jsonb_object_keys(p_payload)) <> 1
       or not (p_payload ? p_record_id)
       or (
         (p_payload -> p_record_id) <> 'null'::jsonb
         and jsonb_typeof(p_payload -> p_record_id) is distinct from 'string'
       ) then
      raise exception using errcode = '22023', message = 'Invalid academic context record.';
    end if;
    if p_operation = 'delete' then
      raise exception using errcode = '22023', message = 'Academic context cannot be deleted.';
    end if;
  else
    if jsonb_typeof(p_payload -> 'id') is distinct from 'string'
       or p_payload ->> 'id' is distinct from p_record_id then
      raise exception using errcode = '22023', message = 'Payload ID must match record ID.';
    end if;
  end if;

  if p_operation = 'delete' and p_payload ->> '_tombstone' is distinct from 'true' then
    raise exception using errcode = '22023', message = 'Deletes must use a tombstone payload.';
  end if;
  if p_operation = 'restore' and p_payload ->> '_tombstone' = 'true' then
    raise exception using errcode = '22023', message = 'Restore payload must be a live record.';
  end if;

  with recursive nodes(value) as (
    select p_payload
    union all
    select descendants.value
      from nodes parent
      cross join lateral (
        select child.value
          from jsonb_each(
            case when jsonb_typeof(parent.value) = 'object' then parent.value else '{}'::jsonb end
          ) child
        union all
        select child.value
          from jsonb_array_elements(
            case when jsonb_typeof(parent.value) = 'array' then parent.value else '[]'::jsonb end
          ) child
      ) descendants
  )
  select exists (
    select 1
      from nodes
      cross join lateral jsonb_object_keys(
        case when jsonb_typeof(nodes.value) = 'object' then nodes.value else '{}'::jsonb end
      ) as keys(key)
     where lower(regexp_replace(keys.key, '[^a-zA-Z0-9]', '', 'g'))
       ~ '(password|passwd|token|credential|apikey|publishablekey|authmetadata|authcredential|authstate|authstatus|authprovider|authflow|authuid|authpermit|offline(access|permit)|grantid|verifiedat|userid|storagekey|supabase(auth|session|config|url|key)|devicecache|deviceoperationalcache|geminiapikey|geminimodel(catalog|prefs|compat)|geminiratecooldown|safetysnapshot|backupmetadata|storagerevision|storagestatus|storagereadonly|storageerror|owner(id|uid|userid)|workspaceid|serverrevision|servercursor|serverchangeseq|lastchangecursor)'
  ) into v_sensitive_key;
  if v_sensitive_key then
    raise exception using errcode = '22023', message = 'Payload contains device-local or credential metadata.';
  end if;

  if p_collection = 'students' and p_payload ? 'photo' then
    if jsonb_typeof(p_payload -> 'photo') <> 'string' then
      raise exception using errcode = '22023', message = 'Student photo must be omitted or a reference string.';
    end if;
    v_photo := p_payload ->> 'photo';
    if v_photo <> '' and (
      v_photo !~ '^https://[^/?#[:space:]]+(/[^?#[:space:]]*)?$'
      or position('@' in v_photo) > 0
    ) then
      raise exception using errcode = '22023', message = 'Inline photos and non-HTTPS photo references stay local.';
    end if;
  end if;
end
$function$;
revoke all on function public._pjok_validate_record(text, text, jsonb, text) from public, anon, authenticated;

create or replace function public._pjok_apply_change(
  p_workspace_id uuid,
  p_collection text,
  p_record_id text,
  p_payload jsonb,
  p_server_revision bigint,
  p_deleted boolean,
  p_mutation_group_id text,
  p_mutation_index integer,
  p_mutation_size integer,
  p_insert_only boolean
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, auth
as $function$
declare
  v_cursor bigint;
  v_deleted_at timestamptz;
  v_changed_at timestamptz := clock_timestamp();
begin
  update public.pjok_workspaces
     set current_server_cursor = current_server_cursor + 1,
         updated_at = v_changed_at
   where id = p_workspace_id
   returning current_server_cursor into v_cursor;

  if not found then
    raise exception using errcode = 'P0002', message = 'Workspace not found.';
  end if;
  v_deleted_at := case when p_deleted then v_changed_at else null end;

  if p_insert_only then
    insert into public.pjok_records (
      workspace_id, collection_name, record_id, payload, server_revision,
      last_change_cursor, deleted_at, server_updated_at
    ) values (
      p_workspace_id, p_collection, p_record_id, p_payload, p_server_revision,
      v_cursor, v_deleted_at, v_changed_at
    );
  else
    insert into public.pjok_records (
      workspace_id, collection_name, record_id, payload, server_revision,
      last_change_cursor, deleted_at, server_updated_at
    ) values (
      p_workspace_id, p_collection, p_record_id, p_payload, p_server_revision,
      v_cursor, v_deleted_at, v_changed_at
    )
    on conflict (workspace_id, collection_name, record_id) do update
      set payload = excluded.payload,
          server_revision = excluded.server_revision,
          last_change_cursor = excluded.last_change_cursor,
          deleted_at = excluded.deleted_at,
          server_updated_at = excluded.server_updated_at;
  end if;

  insert into public.pjok_change_feed (
    workspace_id, server_cursor, mutation_group_id, mutation_index, mutation_size,
    collection_name, record_id, payload, server_revision, deleted_at, changed_at
  ) values (
    p_workspace_id, v_cursor, p_mutation_group_id, p_mutation_index, p_mutation_size,
    p_collection, p_record_id, p_payload, p_server_revision, v_deleted_at, v_changed_at
  );

  return jsonb_build_object(
    'mutationGroupId', p_mutation_group_id,
    'mutationIndex', p_mutation_index,
    'mutationSize', p_mutation_size,
    'collectionName', p_collection,
    'recordId', p_record_id,
    'serverRevision', p_server_revision,
    'serverCursor', v_cursor,
    'deleted', p_deleted
  );
end
$function$;
revoke all on function public._pjok_apply_change(
  uuid, text, text, jsonb, bigint, boolean, text, integer, integer, boolean
)
  from public, anon, authenticated;

create or replace function public.pjok_initialize_workspace()
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, auth
as $function$
declare
  v_user_id uuid := public._pjok_require_user();
  v_workspace public.pjok_workspaces%rowtype;
begin
  insert into public.pjok_workspaces (owner_user_id)
  values (v_user_id)
  on conflict (owner_user_id) do nothing;

  select * into v_workspace
    from public.pjok_workspaces
   where owner_user_id = v_user_id;

  return jsonb_build_object(
    'workspaceId', v_workspace.id,
    'schemaVersion', v_workspace.schema_version,
    'serverCursor', v_workspace.current_server_cursor,
    'initialUploadRequired', not v_workspace.initial_upload_completed
  );
end
$function$;
revoke all on function public.pjok_initialize_workspace() from public, anon, authenticated;

create or replace function public.pjok_workspace_status()
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, auth
as $function$
declare
  v_user_id uuid := public._pjok_require_user();
  v_workspace public.pjok_workspaces%rowtype;
  v_record_count bigint;
begin
  select * into v_workspace
    from public.pjok_workspaces
   where owner_user_id = v_user_id;

  if not found then
    return jsonb_build_object('exists', false);
  end if;

  select count(*) into v_record_count
    from public.pjok_records
   where workspace_id = v_workspace.id;

  return jsonb_build_object(
    'exists', true,
    'workspaceId', v_workspace.id,
    'schemaVersion', v_workspace.schema_version,
    'serverCursor', v_workspace.current_server_cursor,
    'recordCount', v_record_count,
    'initialUploadRequired', not v_workspace.initial_upload_completed
  );
end
$function$;
revoke all on function public.pjok_workspace_status() from public, anon, authenticated;

create or replace function public.pjok_upload_initial(
  p_operation_id text,
  p_snapshot jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, auth
as $function$
declare
  v_user_id uuid := public._pjok_require_user();
  v_workspace public.pjok_workspaces%rowtype;
  v_collection text;
  v_record jsonb;
  v_record_id text;
  v_context_field text;
  v_request jsonb;
  v_previous_request jsonb;
  v_result jsonb;
  v_record_count bigint := 2;
  v_group_size integer;
  v_mutation_index integer := 0;
  v_duplicate_id boolean;
  v_cursor bigint;
begin
  if p_operation_id is null or length(btrim(p_operation_id)) = 0
     or jsonb_typeof(p_snapshot) is distinct from 'object' then
    raise exception using errcode = '22023', message = 'Invalid initial upload request.';
  end if;
  if (p_snapshot - array[
    'schemaVersion', 'activeAcademicYearId', 'activeSemesterId', 'schools',
    'academicYears', 'semesters', 'teachers', 'classes', 'students',
    'studentNotes', 'studentTags', 'sessions', 'schedules', 'attendanceRecords',
    'sessionActivities', 'assessmentDefinitions', 'assessmentSessions',
    'assessmentResults', 'growthRecords', 'studentObservations', 'studentReports'
  ]) <> '{}'::jsonb or (p_snapshot -> 'schemaVersion') is distinct from '8'::jsonb then
    raise exception using errcode = '22023', message = 'Initial upload must contain only V8 business data.';
  end if;
  if not (p_snapshot ? 'activeAcademicYearId')
     or not (p_snapshot ? 'activeSemesterId')
     or ((p_snapshot -> 'activeAcademicYearId') <> 'null'::jsonb
          and jsonb_typeof(p_snapshot -> 'activeAcademicYearId') <> 'string')
     or ((p_snapshot -> 'activeSemesterId') <> 'null'::jsonb
          and jsonb_typeof(p_snapshot -> 'activeSemesterId') <> 'string') then
    raise exception using errcode = '22023', message = 'Initial upload requires valid academic context.';
  end if;

  foreach v_collection in array array[
    'schools', 'academicYears', 'semesters', 'teachers', 'classes', 'students',
    'studentNotes', 'studentTags', 'sessions', 'schedules', 'attendanceRecords',
    'sessionActivities', 'assessmentDefinitions', 'assessmentSessions',
    'assessmentResults', 'growthRecords', 'studentObservations', 'studentReports'
  ] loop
    if jsonb_typeof(p_snapshot -> v_collection) is distinct from 'array' then
      raise exception using errcode = '22023', message = 'Every V8 collection must be an array.';
    end if;
    for v_record in
      select entries.value
        from jsonb_array_elements(p_snapshot -> v_collection)
          with ordinality as entries(value, ordinal)
       order by entries.ordinal
    loop
      if jsonb_typeof(v_record) is distinct from 'object' then
        raise exception using errcode = '22023', message = 'Every collection entry must be an object.';
      end if;
      v_record_id := v_record ->> 'id';
      perform public._pjok_validate_record(v_collection, v_record_id, v_record, 'create');
      v_record_count := v_record_count + 1;
    end loop;
    select exists (
      select 1
        from jsonb_array_elements(p_snapshot -> v_collection) entries(value)
       group by entries.value ->> 'id'
      having count(*) > 1
    ) into v_duplicate_id;
    if v_duplicate_id then
      raise exception using errcode = '22023', message = 'Duplicate record ID in initial collection.';
    end if;
  end loop;

  foreach v_context_field in array array['activeAcademicYearId', 'activeSemesterId']
  loop
    perform public._pjok_validate_record(
      'academicContext',
      v_context_field,
      jsonb_build_object(v_context_field, p_snapshot -> v_context_field),
      'update'
    );
  end loop;
  if v_record_count > 2147483647 then
    raise exception using errcode = '22023', message = 'Initial snapshot contains too many records.';
  end if;
  v_group_size := v_record_count::integer;

  v_request := jsonb_build_object('kind', 'initial_upload', 'snapshot', p_snapshot);
  select * into v_workspace
    from public.pjok_workspaces
   where owner_user_id = v_user_id
   for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'Initialize the workspace before uploading.';
  end if;

  select request_payload, result_payload
    into v_previous_request, v_result
    from public.pjok_applied_operations
   where workspace_id = v_workspace.id and operation_id = p_operation_id;
  if found then
    if v_previous_request <> v_request then
      raise exception using errcode = 'P0001', message = 'Operation ID was already used for a different request.';
    end if;
    return v_result;
  end if;

  if v_workspace.initial_upload_completed
     or v_workspace.current_server_cursor <> 0
     or exists (select 1 from public.pjok_records where workspace_id = v_workspace.id) then
    return jsonb_build_object('status', 'conflict', 'code', 'initial_upload_not_empty');
  end if;

  foreach v_collection in array array[
    'schools', 'academicYears', 'semesters', 'teachers', 'classes', 'students',
    'studentNotes', 'studentTags', 'sessions', 'schedules', 'attendanceRecords',
    'sessionActivities', 'assessmentDefinitions', 'assessmentSessions',
    'assessmentResults', 'growthRecords', 'studentObservations', 'studentReports'
  ] loop
    for v_record in
      select entries.value
        from jsonb_array_elements(p_snapshot -> v_collection)
          with ordinality as entries(value, ordinal)
       order by entries.ordinal
    loop
      v_record_id := v_record ->> 'id';
      v_mutation_index := v_mutation_index + 1;
      perform public._pjok_apply_change(
        v_workspace.id, v_collection, v_record_id, v_record, 1, false,
        p_operation_id, v_mutation_index, v_group_size, true
      );
    end loop;
  end loop;

  foreach v_context_field in array array['activeAcademicYearId', 'activeSemesterId']
  loop
    v_mutation_index := v_mutation_index + 1;
    perform public._pjok_apply_change(
      v_workspace.id,
      'academicContext',
      v_context_field,
      jsonb_build_object(v_context_field, p_snapshot -> v_context_field),
      1,
      false,
      p_operation_id,
      v_mutation_index,
      v_group_size,
      true
    );
  end loop;

  select current_server_cursor into v_cursor
    from public.pjok_workspaces where id = v_workspace.id;
  v_result := jsonb_build_object(
    'status', 'applied',
    'workspaceId', v_workspace.id,
    'serverCursor', v_cursor,
    'recordCount', v_record_count
  );
  insert into public.pjok_applied_operations (
    workspace_id, operation_id, request_payload, result_payload
  ) values (v_workspace.id, p_operation_id, v_request, v_result);
  update public.pjok_workspaces set initial_upload_completed = true
   where id = v_workspace.id;
  return v_result;
end
$function$;
revoke all on function public.pjok_upload_initial(text, jsonb) from public, anon, authenticated;

create or replace function public.pjok_push_mutation_group(
  p_mutation_group_id text,
  p_mutations jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, auth
as $function$
declare
  v_user_id uuid := public._pjok_require_user();
  v_workspace public.pjok_workspaces%rowtype;
  v_operation jsonb;
  v_operation_id text;
  v_collection text;
  v_record_id text;
  v_action text;
  v_expected_revision bigint;
  v_current public.pjok_records%rowtype;
  v_request jsonb;
  v_group_request jsonb;
  v_previous_group_request jsonb;
  v_previous_group_result jsonb;
  v_conflicts jsonb := '[]'::jsonb;
  v_results jsonb := '[]'::jsonb;
  v_result jsonb;
  v_existing_count bigint;
  v_mutation_count integer;
  v_mutation_index integer := 0;
  v_revision bigint;
  v_deleted boolean;
begin
  if p_mutation_group_id is null or length(btrim(p_mutation_group_id)) = 0
     or jsonb_typeof(p_mutations) is distinct from 'array'
     or jsonb_array_length(p_mutations) = 0 then
    raise exception using errcode = '22023', message = 'Mutation group must have an ID and at least one operation.';
  end if;

  select count(*) into v_mutation_count from jsonb_array_elements(p_mutations);
  for v_operation in
    select entries.value
      from jsonb_array_elements(p_mutations)
        with ordinality as entries(value, ordinal)
     order by entries.ordinal
  loop
    v_operation_id := v_operation ->> 'operationId';
    v_collection := v_operation ->> 'collectionName';
    v_record_id := v_operation ->> 'recordId';
    v_action := v_operation ->> 'operation';
    if jsonb_typeof(v_operation) is distinct from 'object'
       or (v_operation - array[
         'operationId', 'collectionName', 'recordId', 'operation',
         'expectedServerRevision', 'payload'
       ]) <> '{}'::jsonb
       or v_operation_id is null or length(btrim(v_operation_id)) = 0
       or left(v_operation_id, length(p_mutation_group_id) + 1) <> p_mutation_group_id || ':'
       or v_collection is null or v_record_id is null
       or v_action is null
       or v_action not in ('create', 'update', 'delete', 'restore') then
      raise exception using errcode = '22023', message = 'Malformed mutation entry.';
    end if;
    perform public._pjok_validate_record(v_collection, v_record_id, v_operation -> 'payload', v_action);
    if v_action = 'create' then
      if not (v_operation ? 'expectedServerRevision')
         or (v_operation -> 'expectedServerRevision') is distinct from 'null'::jsonb then
        raise exception using errcode = '22023', message = 'Create requires a null expected server revision.';
      end if;
    elsif coalesce(v_operation ->> 'expectedServerRevision', '') !~ '^[1-9][0-9]*$' then
      raise exception using errcode = '22023', message = 'Update, delete, and restore require an expected server revision.';
    end if;
  end loop;

  if (select count(distinct value ->> 'operationId') from jsonb_array_elements(p_mutations)) <> v_mutation_count
     or exists (
       select 1
         from jsonb_array_elements(p_mutations) entry(value)
        group by value ->> 'collectionName', value ->> 'recordId'
       having count(*) > 1
     ) then
    raise exception using errcode = '22023', message = 'Operation IDs and record identities must be unique within a group.';
  end if;

  select * into v_workspace
    from public.pjok_workspaces
   where owner_user_id = v_user_id
   for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'Initialize the workspace before pushing changes.';
  end if;
  if not v_workspace.initial_upload_completed then
    raise exception using errcode = 'P0001', message = 'Explicit initial upload is required before pushing changes.';
  end if;

  v_group_request := jsonb_build_object(
    'mutationGroupId', p_mutation_group_id,
    'mutations', p_mutations
  );
  select request_payload, result_payload
    into v_previous_group_request, v_previous_group_result
    from public.pjok_mutation_groups
   where workspace_id = v_workspace.id
     and mutation_group_id = p_mutation_group_id;
  if found then
    if v_previous_group_request <> v_group_request then
      raise exception using errcode = 'P0001', message = 'Mutation group ID was already used for a different request.';
    end if;
    return v_previous_group_result;
  end if;

  select count(*) into v_existing_count
    from public.pjok_applied_operations applied
   where applied.workspace_id = v_workspace.id
     and applied.operation_id in (
       select value ->> 'operationId' from jsonb_array_elements(p_mutations)
     );
  if v_existing_count > 0 then
    raise exception using errcode = 'P0001', message = 'Mutation group replay is incomplete.';
  end if;

  for v_operation in
    select entries.value
      from jsonb_array_elements(p_mutations)
        with ordinality as entries(value, ordinal)
     order by entries.ordinal
  loop
    v_collection := v_operation ->> 'collectionName';
    v_record_id := v_operation ->> 'recordId';
    v_action := v_operation ->> 'operation';
    v_expected_revision := case
      when v_action = 'create' then null
      else (v_operation ->> 'expectedServerRevision')::bigint
    end;
    select * into v_current
      from public.pjok_records
     where workspace_id = v_workspace.id
       and collection_name = v_collection
       and record_id = v_record_id;

    if (v_action = 'create' and found)
       or (v_action in ('update', 'delete')
           and (not found or v_current.deleted_at is not null
                or v_current.server_revision <> v_expected_revision))
       or (v_action = 'restore'
           and (not found or v_current.deleted_at is null
                or v_current.server_revision <> v_expected_revision)) then
      v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
        'operationId', v_operation ->> 'operationId',
        'collectionName', v_collection,
        'recordId', v_record_id,
        'expectedServerRevision', v_expected_revision,
        'currentServerRevision', case when found then v_current.server_revision else null end,
        'currentPayload', case when found then v_current.payload else null end,
        'deleted', case when found then v_current.deleted_at is not null else false end
      ));
    end if;
  end loop;

  if jsonb_array_length(v_conflicts) > 0 then
    v_result := jsonb_build_object(
      'status', 'conflict',
      'mutationGroupId', p_mutation_group_id,
      'conflicts', v_conflicts
    );
    insert into public.pjok_mutation_groups (
      workspace_id, mutation_group_id, request_payload, result_payload, outcome
    ) values (
      v_workspace.id, p_mutation_group_id, v_group_request, v_result, 'conflict'
    );
    return v_result;
  end if;

  for v_operation in
    select entries.value
      from jsonb_array_elements(p_mutations)
        with ordinality as entries(value, ordinal)
     order by entries.ordinal
  loop
    v_operation_id := v_operation ->> 'operationId';
    v_collection := v_operation ->> 'collectionName';
    v_record_id := v_operation ->> 'recordId';
    v_action := v_operation ->> 'operation';
    v_deleted := v_action = 'delete';
    if v_action = 'create' then
      v_revision := 1;
    else
      select server_revision + 1 into v_revision
        from public.pjok_records
       where workspace_id = v_workspace.id
         and collection_name = v_collection
         and record_id = v_record_id;
    end if;

    v_mutation_index := v_mutation_index + 1;
    v_result := public._pjok_apply_change(
      v_workspace.id,
      v_collection,
      v_record_id,
      v_operation -> 'payload',
      v_revision,
      v_deleted,
      p_mutation_group_id,
      v_mutation_index,
      v_mutation_count,
      v_action = 'create'
    );
    v_request := jsonb_build_object('mutationGroupId', p_mutation_group_id, 'operation', v_operation);
    insert into public.pjok_applied_operations (
      workspace_id, operation_id, mutation_group_id, request_payload, result_payload
    ) values (
      v_workspace.id, v_operation_id, p_mutation_group_id, v_request, v_result
    );
    v_results := v_results || jsonb_build_array(v_result);
  end loop;

  v_result := jsonb_build_object(
    'status', 'applied',
    'mutationGroupId', p_mutation_group_id,
    'results', v_results
  );
  insert into public.pjok_mutation_groups (
    workspace_id, mutation_group_id, request_payload, result_payload, outcome
  ) values (
    v_workspace.id, p_mutation_group_id, v_group_request, v_result, 'applied'
  );
  return v_result;
end
$function$;
revoke all on function public.pjok_push_mutation_group(text, jsonb) from public, anon, authenticated;

create or replace function public.pjok_pull_changes(
  p_after_cursor bigint,
  p_limit integer default 100
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, auth
as $function$
declare
  v_user_id uuid := public._pjok_require_user();
  v_workspace public.pjok_workspaces%rowtype;
  v_changes jsonb;
  v_next_cursor bigint;
  v_has_more boolean;
begin
  if p_after_cursor is null or p_after_cursor < 0
     or p_limit is null or p_limit < 1 or p_limit > 500 then
    raise exception using errcode = '22023', message = 'Cursor must be non-negative and page size must be 1..500.';
  end if;

  select * into v_workspace
    from public.pjok_workspaces
   where owner_user_id = v_user_id
   for share;
  if not found then
    raise exception using errcode = 'P0002', message = 'Workspace not found.';
  end if;
  if p_after_cursor > v_workspace.current_server_cursor then
    raise exception using errcode = '22023', message = 'Cursor is ahead of the workspace.';
  end if;

  select coalesce(jsonb_agg(page.item order by page.server_cursor), '[]'::jsonb),
         coalesce(max(page.server_cursor), p_after_cursor)
    into v_changes, v_next_cursor
    from (
      select f.server_cursor,
             jsonb_build_object(
               'serverCursor', f.server_cursor,
               'mutationGroupId', f.mutation_group_id,
               'mutationIndex', f.mutation_index,
               'mutationSize', f.mutation_size,
               'collectionName', f.collection_name,
               'recordId', f.record_id,
               'payload', f.payload,
               'serverRevision', f.server_revision,
               'deletedAt', f.deleted_at,
               'changedAt', f.changed_at
             ) as item
        from public.pjok_change_feed f
       where f.workspace_id = v_workspace.id and f.server_cursor > p_after_cursor
       order by f.server_cursor
       limit p_limit
    ) page;

  select exists (
    select 1 from public.pjok_change_feed
     where workspace_id = v_workspace.id and server_cursor > v_next_cursor
  ) into v_has_more;

  return jsonb_build_object(
    'changes', v_changes,
    'nextCursor', v_next_cursor,
    'hasMore', v_has_more,
    'serverCursor', v_workspace.current_server_cursor
  );
end
$function$;
revoke all on function public.pjok_pull_changes(bigint, integer) from public, anon, authenticated;

revoke all on function public._pjok_require_user() from public, anon, authenticated;
revoke all on function public._pjok_validate_record(text, text, jsonb, text) from public, anon, authenticated;
revoke all on function public._pjok_apply_change(
  uuid, text, text, jsonb, bigint, boolean, text, integer, integer, boolean
) from public, anon, authenticated;
revoke all on function public.pjok_initialize_workspace() from public, anon, authenticated;
revoke all on function public.pjok_workspace_status() from public, anon, authenticated;
revoke all on function public.pjok_upload_initial(text, jsonb) from public, anon, authenticated;
revoke all on function public.pjok_push_mutation_group(text, jsonb) from public, anon, authenticated;
revoke all on function public.pjok_pull_changes(bigint, integer) from public, anon, authenticated;

grant execute on function public.pjok_initialize_workspace() to authenticated;
grant execute on function public.pjok_workspace_status() to authenticated;
grant execute on function public.pjok_upload_initial(text, jsonb) to authenticated;
grant execute on function public.pjok_push_mutation_group(text, jsonb) to authenticated;
grant execute on function public.pjok_pull_changes(bigint, integer) to authenticated;
