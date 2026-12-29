import { siteFromSlug } from "@/lib/inquiries";
import { sendInquiryCopy, type InquiryEmailData } from "@/lib/inquiry-email";

// Fallback for the public parent form when a save cannot be confirmed. It is a
// plain URL so that pages from older releases can still reach it. No login, like
// the form itself; the recipient is fixed on the server.
export const dynamic = "force-dynamic";

const FIELDS = [
  "parentFirst", "parentLast", "phone", "email",
  "child1First", "child1Last", "child1Birthday", "child1DateNeeded",
  "child2First", "child2Last", "child2Birthday", "child2DateNeeded",
] as const;

export async function POST(req: Request) {
  const body = await req.json().catch(() => null);
  const site = siteFromSlug(String(body?.siteSlug ?? ""));
  const data: InquiryEmailData = {};
  for (const key of FIELDS) {
    if (typeof body?.[key] === "string") data[key] = body[key].slice(0, 200);
  }
  if (!site || !data.parentFirst?.trim() || !data.parentLast?.trim() || !data.phone?.trim()) {
    return Response.json({ sent: false }, { status: 400 });
  }
  const sent = await sendInquiryCopy(null, site, data);
  return Response.json({ sent }, { status: sent ? 200 : 502 });
}
