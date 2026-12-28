import { BROADCAST_OFF_LABELS, broadcastSetup } from "@/lib/admin/broadcast";
import { MAX_BROADCAST_BODY_CHARS } from "@/lib/line/broadcast";
import { requireAdmin } from "@/lib/admin/session";
import { createBroadcastAction } from "../../../actions";
import { BroadcastForm } from "../../../_components/client";
import { Card, ErrorBox, PageTitle } from "../../../_components/ui";

/** お知らせの下書きの作成（送信はしない） */
export default async function NewBroadcast() {
  const { mode } = await requireAdmin();
  const setup = broadcastSetup(mode);
  return (
    <>
      <PageTitle back={{ href: "/admin/broadcasts", label: "配信の一覧" }}>お知らせを作る</PageTitle>
      {!setup.recipients ? (
        <ErrorBox>{BROADCAST_OFF_LABELS[setup.reason]}</ErrorBox>
      ) : (
        <>
          <Card className="bg-sky-50">
            <p className="text-base">送り先：試験の宛先 {setup.recipients.length} 人だけ{setup.preview && "（プレビュー：架空の宛先）"}</p>
          </Card>
          <Card><BroadcastForm action={createBroadcastAction} maxChars={MAX_BROADCAST_BODY_CHARS} /></Card>
        </>
      )}
    </>
  );
}
