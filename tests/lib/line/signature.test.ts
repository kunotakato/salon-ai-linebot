import { describe, expect, it } from "vitest";
import { verifyLineSignature } from "@/lib/line/signature";
import { DUMMY_SECRET, sign } from "../../helpers";

const enc = new TextEncoder();
const BODY = '{"destination":"Udummy","events":[]}';
const bodyBytes = enc.encode(BODY);

/** 最後のデータ文字の未使用ビットだけを変えた非正規 Base64（復号すると同じバイト列） */
function nonCanonical(sig: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const i = sig.length - 2; // 32バイト → 44文字（末尾 "=" が1つ）
  const c = alphabet.indexOf(sig[i]);
  return sig.slice(0, i) + alphabet[(c & ~3) | ((c & 3) ^ 1)] + sig.slice(i + 1);
}

describe("verifyLineSignature", () => {
  it("S1: 正しい署名を受け入れる", () => {
    expect(verifyLineSignature(bodyBytes, sign(BODY), DUMMY_SECRET)).toBe(true);
  });

  it("S1: マルチバイト文字を含む本文でも、バイト列のまま検証できる", () => {
    const body = '{"events":[],"note":"ダミー😀"}';
    expect(verifyLineSignature(enc.encode(body), sign(body), DUMMY_SECRET)).toBe(true);
  });

  it("S2: 別のシークレットで作られた署名を拒否する", () => {
    expect(verifyLineSignature(bodyBytes, sign(BODY, "other-dummy-secret"), DUMMY_SECRET)).toBe(false);
  });

  it("S3: 署名がない（null・空文字）場合は拒否する", () => {
    expect(verifyLineSignature(bodyBytes, null, DUMMY_SECRET)).toBe(false);
    expect(verifyLineSignature(bodyBytes, "", DUMMY_SECRET)).toBe(false);
  });

  it("S4: 本文が1バイトでも改ざんされていれば拒否する", () => {
    const sig = sign(BODY);
    expect(verifyLineSignature(enc.encode(BODY.replace("[]", "[ ]")), sig, DUMMY_SECRET)).toBe(false);
  });

  it("S5: 長さの違う署名は例外を出さずに拒否する", () => {
    const sig = sign(BODY);
    expect(() => verifyLineSignature(bodyBytes, "AAAA", DUMMY_SECRET)).not.toThrow();
    expect(verifyLineSignature(bodyBytes, "AAAA", DUMMY_SECRET)).toBe(false);
    expect(verifyLineSignature(bodyBytes, sig + sig, DUMMY_SECRET)).toBe(false);
    expect(verifyLineSignature(bodyBytes, Buffer.alloc(64).toString("base64"), DUMMY_SECRET)).toBe(false);
  });

  it("S6: Base64 として不正な署名を拒否する", () => {
    const sig = sign(BODY);
    for (const bad of [
      "!!!!not*base64!!!!",
      sig.replace(/=$/, ""), // パディング欠落
      sig.replace(/\+/g, "-").replace(/\//g, "_"), // URL-safe
      `${sig}\n`,
      ` ${sig}`,
      `${sig.slice(0, 10)} ${sig.slice(10)}`,
    ]) {
      if (bad === sig) continue; // 置換で変化しなかった場合は対象外
      expect(verifyLineSignature(bodyBytes, bad, DUMMY_SECRET)).toBe(false);
    }
  });

  it("S6: 非正規な Base64（同じバイト列に復号される別表記）を拒否する", () => {
    const sig = sign(BODY);
    const alt = nonCanonical(sig);
    expect(alt).not.toBe(sig);
    expect(Buffer.from(alt, "base64").equals(Buffer.from(sig, "base64"))).toBe(true);
    expect(verifyLineSignature(bodyBytes, alt, DUMMY_SECRET)).toBe(false);
  });
});
