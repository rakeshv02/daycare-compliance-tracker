import { Resend } from "resend";

const WAIT_MS = 5_000;

export type InquiryEmailData = Partial<Record<
  | "parentFirst" | "parentLast" | "phone" | "email"
  | "child1First" | "child1Last" | "child1Birthday" | "child1DateNeeded"
  | "child2First" | "child2Last" | "child2Birthday" | "child2DateNeeded", string>>;

// Record of a parent inquiry kept outside the app. number is null when the
// entry could not be confirmed as saved. Returns true only if the mail provider
// accepted it; a mail problem must never undo or hide a database save.
export async function sendInquiryCopy(number: number | null, site: string, d: InquiryEmailData): Promise<boolean> {
  const label = number === null ? "unconfirmed inquiry" : `inquiry #${number}`;
  const fields: [string, string | undefined][] = [
    ["Parent", `${d.parentFirst ?? ""} ${d.parentLast ?? ""}`],
    ["Phone", d.phone],
    ["Email", d.email],
    ["Child 1", `${d.child1First ?? ""} ${d.child1Last ?? ""}`],
    ["Child 1 birthday", d.child1Birthday],
    ["Child 1 care needed from", d.child1DateNeeded],
    ["Child 2", `${d.child2First ?? ""} ${d.child2Last ?? ""}`],
    ["Child 2 birthday", d.child2Birthday],
    ["Child 2 care needed from", d.child2DateNeeded],
  ];
  const intro = number === null
    ? [`The form at ${site} could NOT confirm this entry was saved.`,
       "Check the waitlist for this phone number. If it is not there, enter the family again."]
    : [`Saved entry #${number} at ${site}`];
  try {
    const resend = new Resend(process.env.RESEND_API_KEY);
    const send = resend.emails.send({
      from: process.env.ALERT_FROM ?? "Blossoms Connect <onboarding@resend.dev>",
      // The mail account can only deliver here until a sending domain is verified.
      to: process.env.INQUIRY_EMAIL ?? "1201warbler@gmail.com",
      subject: number === null
        ? `ACTION NEEDED: parent inquiry may not be saved (${site})`
        : `Parent inquiry #${number} saved (${site})`,
      text: [...intro, "", ...fields.filter(([, v]) => v?.trim()).map(([k, v]) => `${k}: ${v!.trim()}`)].join("\n"),
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timed out")), WAIT_MS); });
    const { error } = await Promise.race([send, timeout]).finally(() => clearTimeout(timer));
    if (!error) return true;
    console.error(`Email for ${label} failed: ${error.message}`);
  } catch (err) {
    console.error(`Email for ${label} failed: ${err instanceof Error ? err.message : "unknown error"}`);
  }
  return false;
}
