import { deflateSync } from "node:zlib";

type Part = string | Buffer;

/** A PDF of these objects. The first one is the catalog. */
function pdf(objects: Part[], trailer = ""): Buffer {
  const parts: Buffer[] = [Buffer.from("%PDF-1.4\n")];
  const offsets: number[] = [];
  let size = parts[0]!.length;
  const add = (part: Part) => {
    const bytes = Buffer.from(part as string);
    parts.push(bytes);
    size += bytes.length;
  };
  objects.forEach((object, index) => {
    offsets.push(size);
    add(`${index + 1} 0 obj\n`);
    add(object);
    add("\nendobj\n");
  });
  const start = size;
  add(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}`);
  add(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${trailer} >>\nstartxref\n${start}\n%%EOF\n`);
  return Buffer.concat(parts);
}

const stream = (data: Part, entries = "") => {
  const bytes = Buffer.from(data as string);
  return Buffer.concat([Buffer.from(`<< /Length ${bytes.length} ${entries} >>\nstream\n`), bytes, Buffer.from("\nendstream")]);
};

function withPages(contents: Part[], trailer = "", resources = "/Font << /F1 3 0 R >>"): Buffer {
  const first = 5;
  return pdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${contents.length} /Kids [${contents.map((_, n) => `${first + 2 * n} 0 R`).join(" ")}] >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    // One grey dot, for the page that is only a picture.
    stream(Buffer.from([128]), "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8"),
    ...contents.flatMap((content, n) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << ${resources} >> /Contents ${first + 2 * n + 1} 0 R >>`,
      content,
    ]),
  ], trailer);
}

/** Every page has the given lines of text. */
export const textPdf = (...pages: string[][]) =>
  withPages(pages.map((lines) => stream(`BT /F1 12 Tf 14 TL 50 780 Td ${lines.map((line) => `(${line}) Tj T*`).join(" ")} ET`)));

export const picturePdf = () => withPages([stream("q 500 0 0 700 50 50 cm /Im1 Do Q")], "", "/XObject << /Im1 4 0 R >>");

/** Opens only with a password that nobody knows. */
export const lockedPdf = () => {
  const hex = (byte: string) => `<${byte.repeat(32)}>`;
  return withPages([stream("BT ET")], `/ID [${hex("01")} ${hex("01")}] /Encrypt << /Filter /Standard /V 1 /R 2 /P -4 /O ${hex("a1")} /U ${hex("b2")} >>`);
};

/** A small file whose only page unpacks to `megabytes` of blanks. */
export const bombPdf = (megabytes: number) => withPages([stream(deflateSync(Buffer.alloc(megabytes * 1024 * 1024, " ")), "/Filter /FlateDecode")]);

/** Keeps a reader busy for minutes: 50 pages, each with 30 MB of tiny instructions. */
export const busyPdf = () =>
  withPages(Array(50).fill(stream(deflateSync(Buffer.from("BT /F1 1 Tf (a) Tj ET\n".repeat(1_300_000))), "/Filter /FlateDecode")));
