\set ON_ERROR_STOP on

delete from auth.users
 where id = '00000000-0000-4000-8000-0000000000c3';

insert into auth.users (
  id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) values (
  '00000000-0000-4000-8000-0000000000c3',
  'authenticated', 'authenticated', 's04-cursor@example.invalid', '',
  now(), '{}'::jsonb, '{}'::jsonb, now(), now()
);

select set_config('request.jwt.claim.role', 'authenticated', false);
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000c3', false);
set role authenticated;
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
reset role;
