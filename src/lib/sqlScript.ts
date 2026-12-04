/**
 * Supabase SQL Script
 * 
 * 특징:
 * 1. 학생 로그인 없이(No-Auth) 쓰되 RLS를 켜서 읽기 허용·쓰기는 형식/범위 제한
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
-- 로그인 없이 쓰는 앱이라 "아무나 전부"는 막을 수 없지만, 위험한 동작은 막고 필요한 동작만 허용합니다.
ALTER TABLE public.students ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.submissions ENABLE ROW LEVEL SECURITY;

-- 5. [권한] 필요한 것만 허용 (TRUNCATE·TRIGGER·REFERENCES 등은 주지 않음)
REVOKE ALL ON TABLE public.students, public.assignments, public.submissions FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.students, public.assignments TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.submissions TO anon, authenticated;
GRANT ALL ON TABLE public.students, public.assignments, public.submissions TO service_role;

-- 정책: 읽기는 모두 허용, 쓰기는 내용 형식이 올바를 때만 허용
DROP POLICY IF EXISTS "read students" ON public.students;
DROP POLICY IF EXISTS "write students" ON public.students;
DROP POLICY IF EXISTS "read assignments" ON public.assignments;
DROP POLICY IF EXISTS "write assignments" ON public.assignments;
DROP POLICY IF EXISTS "read submissions" ON public.submissions;
DROP POLICY IF EXISTS "write submissions" ON public.submissions;

CREATE POLICY "read students" ON public.students FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "read assignments" ON public.assignments FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "read submissions" ON public.submissions FOR SELECT TO anon, authenticated USING (true);

CREATE POLICY "write students" ON public.students FOR ALL TO anon, authenticated
  USING (true)
  WITH CHECK (char_length(name) BETWEEN 1 AND 30 AND student_number BETWEEN 1 AND 99);
CREATE POLICY "write assignments" ON public.assignments FOR ALL TO anon, authenticated
  USING (true)
  WITH CHECK (char_length(title) BETWEEN 1 AND 100 AND char_length(coalesce(description, '')) <= 300);
CREATE POLICY "write submissions" ON public.submissions FOR ALL TO anon, authenticated
  USING (true)
  WITH CHECK (
    EXISTS (SELECT 1 FROM public.students s WHERE s.id = student_id)
    AND EXISTS (SELECT 1 FROM public.assignments a WHERE a.id = assignment_id)
  );

-- 표 하나에 쌓이는 양 제한 (장난으로 수만 줄 넣는 것 방지)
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
CREATE TRIGGER limit_students BEFORE INSERT ON public.students FOR EACH ROW EXECUTE FUNCTION public.limit_rows(100);
CREATE TRIGGER limit_assignments BEFORE INSERT ON public.assignments FOR EACH ROW EXECUTE FUNCTION public.limit_rows(300);
CREATE TRIGGER limit_submissions BEFORE INSERT ON public.submissions FOR EACH ROW EXECUTE FUNCTION public.limit_rows(30000);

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
