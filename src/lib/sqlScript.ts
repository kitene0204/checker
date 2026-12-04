/**
 * Supabase SQL Script
 * 
 * 특징:
 * 1. 학생은 로그인 없이 읽기·제출 체크만, 명렬표/과제 관리는 선생님 비밀번호(RPC)로만
 * 2. anon에는 필요한 권한만 부여 (TRUNCATE 등 제외), 제출표는 실제 학생·과제만 연결 가능
 * 3. 모든 브라우저 및 전자칠판 간 즉시 동기화되도록 REPLICA IDENTITY FULL 및 supabase_realtime Publication 등록
 * 4. 클라이언트와 100% 일치하는 정규 UUID 기본 학생 20명 및 첫 번째 과제 샘플 데이터 자동 포함
 */
export const SUPABASE_SQL_SCRIPT = `-- ========================================================
-- 우리반 전자칠판 과제 제출 체크 시스템 (Supabase DDL & RLS 적용)
-- ========================================================

-- 1. 학생 명렬표 테이블 생성
CREATE TABLE IF NOT EXISTS public.students (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    student_number INT NOT NULL,
    name TEXT NOT NULL,
    created_at TIMESTAMPTZ DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- 2. 과제 목록 테이블 생성
CREATE TABLE IF NOT EXISTS public.assignments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title TEXT NOT NULL,
    description TEXT DEFAULT '',
    is_active BOOLEAN DEFAULT true NOT NULL,
    created_at TIMESTAMPTZ DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- 3. 과제 제출 상태 테이블 생성
CREATE TABLE IF NOT EXISTS public.submissions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    student_id UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    assignment_id UUID NOT NULL REFERENCES public.assignments(id) ON DELETE CASCADE,
    is_submitted BOOLEAN DEFAULT false NOT NULL,
    submitted_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT timezone('utc'::text, now()) NOT NULL,
    CONSTRAINT unique_student_assignment UNIQUE(student_id, assignment_id)
);

-- 4. [보안] RLS(Row Level Security) 켜기
ALTER TABLE public.students ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.submissions ENABLE ROW LEVEL SECURITY;

-- 5. [권한] 학생(익명)은 "읽기"와 "제출 체크"만 가능
--    명렬표·과제 수정/삭제는 아래 선생님 비밀번호 함수(RPC)로만 가능
REVOKE ALL ON TABLE public.students, public.assignments, public.submissions FROM anon, authenticated;
GRANT SELECT ON TABLE public.students, public.assignments TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.submissions TO anon, authenticated;
GRANT ALL ON TABLE public.students, public.assignments, public.submissions TO service_role;

DROP POLICY IF EXISTS "read students" ON public.students;
DROP POLICY IF EXISTS "write students" ON public.students;
DROP POLICY IF EXISTS "read assignments" ON public.assignments;
DROP POLICY IF EXISTS "write assignments" ON public.assignments;
DROP POLICY IF EXISTS "read submissions" ON public.submissions;
DROP POLICY IF EXISTS "write submissions" ON public.submissions;
DROP POLICY IF EXISTS "insert submissions" ON public.submissions;
DROP POLICY IF EXISTS "update submissions" ON public.submissions;

CREATE POLICY "read students" ON public.students FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "read assignments" ON public.assignments FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "read submissions" ON public.submissions FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "insert submissions" ON public.submissions FOR INSERT TO anon, authenticated
  WITH CHECK (
    EXISTS (SELECT 1 FROM public.students s WHERE s.id = student_id)
    AND EXISTS (SELECT 1 FROM public.assignments a WHERE a.id = assignment_id)
  );
CREATE POLICY "update submissions" ON public.submissions FOR UPDATE TO anon, authenticated
  USING (true)
  WITH CHECK (
    EXISTS (SELECT 1 FROM public.students s WHERE s.id = student_id)
    AND EXISTS (SELECT 1 FROM public.assignments a WHERE a.id = assignment_id)
  );

-- 표 하나에 쌓이는 양 제한
CREATE OR REPLACE FUNCTION public.limit_rows() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE cnt int;
BEGIN
  EXECUTE format('SELECT count(*) FROM %I.%I', TG_TABLE_SCHEMA, TG_TABLE_NAME) INTO cnt;
  IF cnt >= TG_ARGV[0]::int THEN
    RAISE EXCEPTION '% 표의 최대 줄 수(%)를 넘었습니다', TG_TABLE_NAME, TG_ARGV[0];
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS limit_students ON public.students;
DROP TRIGGER IF EXISTS limit_assignments ON public.assignments;
DROP TRIGGER IF EXISTS limit_submissions ON public.submissions;
CREATE TRIGGER limit_students BEFORE INSERT ON public.students FOR EACH ROW EXECUTE FUNCTION public.limit_rows(200);
CREATE TRIGGER limit_assignments BEFORE INSERT ON public.assignments FOR EACH ROW EXECUTE FUNCTION public.limit_rows(500);
CREATE TRIGGER limit_submissions BEFORE INSERT ON public.submissions FOR EACH ROW EXECUTE FUNCTION public.limit_rows(30000);

-- 5-1. 선생님 비밀번호 보관 (비밀번호는 알아볼 수 없게 바꿔 저장, 밖에서는 읽을 수 없음)
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
CREATE TABLE IF NOT EXISTS public.checker_secret (
  id TEXT PRIMARY KEY,
  pw_hash TEXT NOT NULL
);
ALTER TABLE public.checker_secret ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.checker_secret FROM anon, authenticated;
-- 처음 비밀번호는 1234 입니다. 선생님 도구에서 바로 바꿔 주세요!
INSERT INTO public.checker_secret (id, pw_hash)
VALUES ('teacher', extensions.crypt('1234', extensions.gen_salt('bf')))
ON CONFLICT (id) DO NOTHING;

CREATE OR REPLACE FUNCTION public.checker_check_password(pw TEXT) RETURNS BOOLEAN
LANGUAGE sql SECURITY DEFINER SET search_path = public, extensions STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.checker_secret
    WHERE id = 'teacher' AND pw_hash = extensions.crypt(coalesce(pw, ''), pw_hash)
  );
$$;

-- 틀린 비밀번호는 잠깐 쉬게 해서 무작위 대입을 어렵게 함
CREATE OR REPLACE FUNCTION public.checker_require(pw TEXT) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
BEGIN
  IF NOT public.checker_check_password(pw) THEN
    PERFORM pg_sleep(1);
    RAISE EXCEPTION '선생님 비밀번호가 맞지 않습니다' USING ERRCODE = '28P01';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.checker_change_password(pw TEXT, new_pw TEXT) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
BEGIN
  PERFORM public.checker_require(pw);
  IF char_length(coalesce(new_pw, '')) < 4 THEN
    RAISE EXCEPTION '새 비밀번호는 4자 이상이어야 합니다';
  END IF;
  UPDATE public.checker_secret SET pw_hash = extensions.crypt(new_pw, extensions.gen_salt('bf')) WHERE id = 'teacher';
  RETURN TRUE;
END $$;

-- 명렬표 저장 (있으면 고치고, 목록에 없는 학생만 삭제 → 제출 기록 유지)
CREATE OR REPLACE FUNCTION public.checker_save_students(pw TEXT, rows JSONB) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
BEGIN
  PERFORM public.checker_require(pw);
  IF jsonb_typeof(rows) <> 'array' OR jsonb_array_length(rows) > 100 THEN
    RAISE EXCEPTION '학생 목록 형식이 올바르지 않습니다';
  END IF;
  DELETE FROM public.students WHERE id NOT IN (SELECT (r->>'id')::uuid FROM jsonb_array_elements(rows) r);
  INSERT INTO public.students (id, student_number, name)
  SELECT (r->>'id')::uuid,
         least(greatest((r->>'student_number')::int, 1), 99),
         left(btrim(r->>'name'), 30)
  FROM jsonb_array_elements(rows) r
  WHERE btrim(coalesce(r->>'name', '')) <> ''
  ON CONFLICT (id) DO UPDATE SET student_number = EXCLUDED.student_number, name = EXCLUDED.name;
  RETURN TRUE;
END $$;

CREATE OR REPLACE FUNCTION public.checker_set_active(pw TEXT, assignment_id UUID) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
BEGIN
  PERFORM public.checker_require(pw);
  UPDATE public.assignments SET is_active = (id = assignment_id);
  RETURN TRUE;
END $$;

CREATE OR REPLACE FUNCTION public.checker_create_assignment(pw TEXT, new_id UUID, new_title TEXT, new_desc TEXT DEFAULT '') RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
BEGIN
  PERFORM public.checker_require(pw);
  IF btrim(coalesce(new_title, '')) = '' THEN
    RAISE EXCEPTION '과제 제목이 비어 있습니다';
  END IF;
  UPDATE public.assignments SET is_active = FALSE;
  INSERT INTO public.assignments (id, title, description, is_active)
  VALUES (new_id, left(btrim(new_title), 100), left(coalesce(new_desc, ''), 300), TRUE);
  RETURN TRUE;
END $$;

CREATE OR REPLACE FUNCTION public.checker_delete_assignment(pw TEXT, assignment_id UUID) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
BEGIN
  PERFORM public.checker_require(pw);
  DELETE FROM public.assignments WHERE id = assignment_id;
  IF NOT EXISTS (SELECT 1 FROM public.assignments WHERE is_active) THEN
    UPDATE public.assignments SET is_active = TRUE
    WHERE id = (SELECT id FROM public.assignments ORDER BY created_at LIMIT 1);
  END IF;
  RETURN TRUE;
END $$;

CREATE OR REPLACE FUNCTION public.checker_reset_submissions(pw TEXT, assignment_id UUID) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
BEGIN
  PERFORM public.checker_require(pw);
  UPDATE public.submissions s SET is_submitted = FALSE, submitted_at = NULL WHERE s.assignment_id = checker_reset_submissions.assignment_id;
  RETURN TRUE;
END $$;

-- 함수는 외부(앱)에서 호출 가능하도록, 단 비밀번호를 모르면 아무것도 못 함
REVOKE ALL ON FUNCTION public.checker_require(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.checker_check_password(TEXT),
  public.checker_change_password(TEXT, TEXT),
  public.checker_save_students(TEXT, JSONB),
  public.checker_set_active(TEXT, UUID),
  public.checker_create_assignment(TEXT, UUID, TEXT, TEXT),
  public.checker_delete_assignment(TEXT, UUID),
  public.checker_reset_submissions(TEXT, UUID)
TO anon, authenticated;

-- 6. [실시간 레코드 복제 설정] 실시간 이벤트 시 전체 변경 행 데이터 전송
ALTER TABLE public.students REPLICA IDENTITY FULL;
ALTER TABLE public.assignments REPLICA IDENTITY FULL;
ALTER TABLE public.submissions REPLICA IDENTITY FULL;

-- 7. [실시간 구독 활성화] Supabase Realtime Publication 등록
-- 연결된 모든 브라우저와 전자칠판이 변경 사항을 즉시(0.1초) 수신하도록 설정
BEGIN;
  DROP PUBLICATION IF EXISTS supabase_realtime;
  CREATE PUBLICATION supabase_realtime FOR TABLE public.students, public.assignments, public.submissions;
COMMIT;

-- 8. 초기 샘플 데이터 입력 (클라이언트와 100% 일치하는 고유 UUID)
-- (1) 기본 과제 생성
INSERT INTO public.assignments (id, title, description, is_active)
VALUES 
  ('11111111-1111-1111-1111-111111111111', '수학 익힘책 42~45쪽', '채점 후 틀린 문제 고치고 제출하기', true)
ON CONFLICT (id) DO NOTHING;

-- (2) 우리반 기본 학생 20명 등록 (클라이언트 기본값과 일치하는 UUID)
INSERT INTO public.students (id, student_number, name) VALUES
('00000000-0000-0000-0000-000000000001', 1, '강민준'),
('00000000-0000-0000-0000-000000000002', 2, '고서연'),
('00000000-0000-0000-0000-000000000003', 3, '김도윤'),
('00000000-0000-0000-0000-000000000004', 4, '김예은'),
('00000000-0000-0000-0000-000000000005', 5, '문지호'),
('00000000-0000-0000-0000-000000000006', 6, '박하은'),
('00000000-0000-0000-0000-000000000007', 7, '배준우'),
('00000000-0000-0000-0000-000000000008', 8, '서서아'),
('00000000-0000-0000-0000-000000000009', 9, '송지후'),
('00000000-0000-0000-0000-000000000010', 10, '신수아'),
('00000000-0000-0000-0000-000000000011', 11, '유도현'),
('00000000-0000-0000-0000-000000000012', 12, '윤채원'),
('00000000-0000-0000-0000-000000000013', 13, '이로운'),
('00000000-0000-0000-0000-000000000014', 14, '이시우'),
('00000000-0000-0000-0000-000000000015', 15, '임지유'),
('00000000-0000-0000-0000-000000000016', 16, '정시윤'),
('00000000-0000-0000-0000-000000000017', 17, '조은우'),
('00000000-0000-0000-0000-000000000018', 18, '최민서'),
('00000000-0000-0000-0000-000000000019', 19, '하선우'),
('00000000-0000-0000-0000-000000000020', 20, '한유나')
ON CONFLICT (id) DO NOTHING;

-- 완료 안내 메시지
SELECT '우리반 전자칠판 테이블 생성, RLS 적용 및 Realtime 등록 완료!' AS result;
`;
