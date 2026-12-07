// 불량(결번) 신청 통화 녹음 파일.
//  POST (해당 광고주)          불량 신청할 때 녹음을 올린다 (m4a·mp3·wav·amr 등, 4MB까지, 배정 건당 1개)
//  GET  (관리자·해당 광고주)   ?assignment=배정ID  녹음을 내려받는다
import { crossSite, readToken, stillValid } from "@/lib/server/auth";
import { ensureTable, loadState, sql } from "@/lib/server/db";
import { audit, clientIp, forbidden, guarded, overLimit, tooMany } from "@/lib/server/ops";
import { AUDIO, fileResponse, readUpload } from "@/lib/server/upload";

export const dynamic = "force-dynamic";

const bad = (error: string, status = 400) => Response.json({ error }, { status });

export const POST = guarded("불량 녹음 첨부", async (req) => {
  if (crossSite(req)) return forbidden();
  const who = readToken(req);
  const { data } = await loadState();
  if (!who || !stillValid(data, who) || who.role !== "advertiser") return forbidden();
  if (await overLimit(`defect-up:${who.id}`, 20, 60)) return tooMany(1);
  const form = await req.formData().catch(() => null);
  const id = String(form?.get("assignment") ?? "");
  const file = form?.get("file");
  if (!id || !(file instanceof File)) return bad("DB와 녹음 파일을 선택해 주세요.");
  const asg = data.assignments.find((a) => a.id === id);
  if (!asg || asg.advertiserId !== who.id) return bad("DB를 찾을 수 없습니다.", 404);
  const up = await readUpload(file, "통화녹음", AUDIO);
  if (typeof up === "string") return bad(up);
  await ensureTable();
  await sql`insert into defect_files (assignment_id, name, mime, size, data, at)
    values (${id}, ${up.name}, ${up.mime}, ${up.size}, decode(${up.b64}, 'base64'), now())
    on conflict (assignment_id) do update set name = excluded.name, mime = excluded.mime, size = excluded.size, data = excluded.data, at = now()`;
  const adv = data.advertisers.find((a) => a.id === who.id);
  await audit({ actor: adv?.name ?? who.id, role: "advertiser", action: "불량 녹음 첨부", detail: `배정 ${id} · ${up.name}`, ip: clientIp(req) });
  return Response.json({ ok: true });
});

export const GET = guarded("불량 녹음 내려받기", async (req) => {
  const id = new URL(req.url).searchParams.get("assignment") ?? "";
  const who = readToken(req);
  const { data } = await loadState();
  if (!who || !stillValid(data, who)) return bad("다시 로그인해 주세요.", 401);
  const asg = data.assignments.find((a) => a.id === id);
  // 관리자이거나, 그 DB를 받은 광고주만 받을 수 있다.
  if (!asg || !(who.role === "admin" || (who.role === "advertiser" && asg.advertiserId === who.id))) return bad("파일을 찾을 수 없습니다.", 404);
  if (await overLimit(`defect-down:${who.id}`, 60, 60)) return tooMany(1);
  await ensureTable();
  const rows = (await sql`select name, mime, encode(data, 'base64') as b64 from defect_files where assignment_id = ${id}`) as { name: string; mime: string; b64: string }[];
  if (!rows[0]) return bad("서버에 저장된 녹음 파일이 없습니다. 이 기능이 생기기 전에 신청된 건은 파일 이름만 남아 있습니다.", 404);
  return fileResponse(rows[0]);
});
