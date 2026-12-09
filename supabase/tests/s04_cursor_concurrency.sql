-- Setup for a manual two-session cursor test. Run only on a disposable local
-- Supabase database as its database owner. The synthetic user and workspace
-- persist in that disposable database so two sessions can coordinate.
begin;

insert into auth.users (
  id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) values (
  '00000000-0000-4000-8000-0000000000c3',
  'authenticated', 'authenticated', 's04-cursor@example.invalid', '',
  now(), '{}'::jsonb, '{}'::jsonb, now(), now()
)
on conflict (id) do nothing;

select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000c3', true);
select public.pjok_initialize_workspace();
select public.pjok_upload_initial(
  's04-cursor-initial',
  jsonb_build_object(
    'schemaVersion', 8,
    'activeAcademicYearId', null,
    'activeSemesterId', null,
    'schools', '[]'::jsonb,
    'academicYears', '[]'::jsonb,
    'semesters', '[]'::jsonb,
    'teachers', '[]'::jsonb,
    'classes', '[]'::jsonb,
    'students', '[]'::jsonb,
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
  )
);
commit;

-- Record the workspace cursor before starting the sessions:
-- select current_server_cursor
--   from public.pjok_workspaces
--  where owner_user_id = '00000000-0000-4000-8000-0000000000c3';
--
-- SESSION A (database owner on the disposable local project):
-- begin;
-- select set_config('request.jwt.claim.role', 'authenticated', true);
-- select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000c3', true);
-- select id from public.pjok_workspaces
--  where owner_user_id = '00000000-0000-4000-8000-0000000000c3' for update;
-- select pg_sleep(3);
-- select public.pjok_push_mutation_group(
--   's04-cursor-a',
--   '[{"operationId":"s04-cursor-a:0","collectionName":"students","recordId":"cursor-a","operation":"create","expectedServerRevision":null,"payload":{"id":"cursor-a","name":"Synthetic A"}}]'::jsonb
-- );
-- commit;
--
-- Start SESSION B while SESSION A is in pg_sleep:
-- begin;
-- select set_config('request.jwt.claim.role', 'authenticated', true);
-- select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000c3', true);
-- select public.pjok_push_mutation_group(
--   's04-cursor-b',
--   '[{"operationId":"s04-cursor-b:0","collectionName":"students","recordId":"cursor-b","operation":"create","expectedServerRevision":null,"payload":{"id":"cursor-b","name":"Synthetic B"}}]'::jsonb
-- );
-- commit;
--
-- After both sessions commit, this must return two adjacent cursors:
select f.server_cursor, f.record_id,
       lag(f.server_cursor) over (order by f.server_cursor) as previous_cursor
  from public.pjok_change_feed f
  join public.pjok_workspaces w on w.id = f.workspace_id
 where w.owner_user_id = '00000000-0000-4000-8000-0000000000c3'
   and f.record_id in ('cursor-a', 'cursor-b')
 order by f.server_cursor;
--
-- Pull from the cursor recorded before the two sessions, using a page size >= 2.
-- Both records must appear once and have consecutive serverCursor values.
