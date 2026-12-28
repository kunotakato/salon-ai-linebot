insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-00000000a001', 'admin@example.test'),
  ('00000000-0000-4000-8000-00000000b002', 'user@example.test');
insert into private.admin_users (user_id) values ('00000000-0000-4000-8000-00000000a001');
insert into auth.sessions (id, user_id) values
  ('00000000-0000-4000-8000-0000000005a1', '00000000-0000-4000-8000-00000000a001'),
  ('00000000-0000-4000-8000-0000000005b2', '00000000-0000-4000-8000-00000000b002');
insert into public.menus (name, price_yen, duration_min) values
  ('【架空】カット', 4400, 60), ('【架空】トリートメント', 3300, 30), ('【架空】カラー', 6600, 90);
insert into public.faq (category, question, answer) values
  ('hours',       '【架空】営業時間は？',  '【架空】10時から19時です。'),
  ('price',       '【架空】カットの料金は？', '【架空】カットは4,400円です。'),
  ('parking',     '【架空】駐車場は？',    '【架空】近くのコインパーキングをご利用ください。'),
  ('combination', '【架空】カットと【架空】カラーの時間は？', '【架空】カットと【架空】カラーで約2時間半です。');
