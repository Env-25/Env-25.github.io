/**
 * CHBE Hackathon API (Function URL).
 *
 * All write actions require a valid Cognito ID token (Bearer).
 *
 * GET  ?me=1                                   → current user's participant record (or null)
 * GET  ?status=1                               → { signupEnabled, spots:{ firstYearTeams, upperYear } }
 * POST { action:"validate-partner", ... }      → check a first-year partner is eligible (no write)
 * POST { action:"register-first-year", ... }   → register a 2-person first-year team
 * POST { action:"register-upper-year", ... }   → register an upper-year participant
 *
 * CORS is configured on the Function URL — do not set CORS headers here.
 */
import { randomUUID } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  ScanCommand,
  UpdateCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  CognitoIdentityProviderClient,
  ListUsersCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { CognitoJwtVerifier } from "aws-jwt-verify";

const REGION = process.env.AWS_REGION || "us-east-2";
const TABLE = process.env.HACKATHON_TABLE || "hackathon-participants";
const USER_POOL_ID = process.env.COGNITO_USER_POOL_ID || "";
const CLIENT_ID = process.env.COGNITO_CLIENT_ID || "";
/** FIFO email queue drained by the chbe-admin consumer (same queue orders/contact use). */
const EMAIL_QUEUE_URL = process.env.EMAIL_QUEUE_URL || "";
const SES_FROM =
  process.env.SES_FROM || "UBC CHBE Hackathon <hackathon@ubcchbecouncil.com>";
const SITE_URL = (process.env.SITE_URL || "https://ubcchbecouncil.com").replace(/\/$/, "");

/** Flip to false to close signups (page still loads, register calls are rejected). */
const SIGNUP_ENABLED = process.env.HACKATHON_SIGNUP_ENABLED !== "false";
/** Require a verified email before registering (matches the orders flow). */
const REQUIRE_VERIFIED_EMAIL = process.env.HACKATHON_REQUIRE_VERIFIED !== "false";

/**
 * Reserved partition-key rows that store incrementing participant-ID counters.
 * Upper-year IDs start at 1001; first-year pair IDs start at 2001 (lead + partner are consecutive).
 */
const COUNTER_KEY_UPPER = "__ID_COUNTER_UPPER__";
const COUNTER_KEY_FIRST = "__ID_COUNTER_FIRST__";
const PARTICIPANT_ID_UPPER_START = 1001;
const PARTICIPANT_ID_FIRST_START = 2001;
const COUNTER_KEYS = new Set([COUNTER_KEY_UPPER, COUNTER_KEY_FIRST, "__TEAM_COUNTER__"]);

/**
 * Capacity per pool (individual participants). First years count 2 per signup.
 * 5th year / "other" share the 4th-year pool. Anyone past capacity is waitlisted.
 */
function capFromEnv(name, fallback) {
  const n = Math.floor(Number(process.env[name]));
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
const CAPACITY = {
  first: capFromEnv("HACKATHON_CAP_FIRST", 48),
  "2nd": capFromEnv("HACKATHON_CAP_SECOND", 24),
  "3rd": capFromEnv("HACKATHON_CAP_THIRD", 24),
  "4th": capFromEnv("HACKATHON_CAP_FOURTH", 24),
};

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }), {
  marshallOptions: { removeUndefinedValues: true },
});
const cognito = new CognitoIdentityProviderClient({ region: REGION });
const sqs = new SQSClient({ region: REGION });

const verifier =
  USER_POOL_ID && CLIENT_ID
    ? CognitoJwtVerifier.create({
        userPoolId: USER_POOL_ID,
        tokenUse: "id",
        clientId: CLIENT_ID,
      })
    : null;

const ACADEMIC_YEARS = ["2nd", "3rd", "4th", "5th", "other"];

function json(statusCode, body) {
  return {
    statusCode,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

function parseBody(event) {
  if (!event?.body) return {};
  const raw = event.isBase64Encoded
    ? Buffer.from(event.body, "base64").toString("utf8")
    : event.body;
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function getBearer(event) {
  const h = event?.headers || {};
  const auth = h.authorization || h.Authorization || "";
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  return m ? m[1].trim() : "";
}

async function requireUser(event) {
  if (!verifier) {
    throw Object.assign(new Error("Auth is not configured on the server."), {
      status: 500,
    });
  }
  const token = getBearer(event);
  if (!token) {
    throw Object.assign(new Error("Sign in required."), { status: 401 });
  }
  try {
    const payload = await verifier.verify(token);
    return {
      sub: String(payload.sub || ""),
      email: String(payload.email || "").trim().toLowerCase(),
      name: String(payload.name || ""),
      emailVerified:
        payload.email_verified === true || payload.email_verified === "true",
    };
  } catch {
    throw Object.assign(
      new Error("Invalid or expired session. Sign in again."),
      { status: 401 }
    );
  }
}

function normalizeStudentNumber(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  return digits;
}

function looksLikeEmail(email) {
  return typeof email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function registeredBodyHtml(name, participantId) {
  return `              <h1 style="margin:0 0 12px;font-family:Georgia,'Times New Roman',serif;font-size:26px;font-weight:700;line-height:1.25;color:#3a4b4a;">You're registered!</h1>
              <p style="margin:0 0 18px;font-size:15px;line-height:1.6;color:rgba(58,75,74,0.8);">
                Hi ${escapeHtml(name || "there")}, you have registered for the <strong>CHBE Hackathon</strong>.
              </p>
              <p style="margin:0 0 6px;font-size:13px;color:rgba(58,75,74,0.65);">Your participant ID</p>
              <p style="margin:0 0 20px;font-family:Georgia,'Times New Roman',serif;font-size:30px;font-weight:700;color:#4a8550;">#${escapeHtml(String(participantId))}</p>
              <p style="margin:0 0 18px;font-size:14px;line-height:1.7;color:rgba(58,75,74,0.8);">
                You can access the hackathon participant portal any time to view your info and, later, submission instructions.
              </p>`;
}

function waitlistBodyHtml(name) {
  return `              <h1 style="margin:0 0 12px;font-family:Georgia,'Times New Roman',serif;font-size:26px;font-weight:700;line-height:1.25;color:#3a4b4a;">You're on the waitlist</h1>
              <p style="margin:0 0 18px;font-size:15px;line-height:1.6;color:rgba(58,75,74,0.8);">
                Hi ${escapeHtml(name || "there")}, you have been added to the waitlist for the <strong>CHBE Hackathon</strong> because of high registration.
              </p>
              <p style="margin:0 0 18px;font-size:14px;line-height:1.7;color:rgba(58,75,74,0.8);">
                If spots open up, we will assign you to a team automatically and notify you by email. There's nothing else you need to do.
              </p>
              <p style="margin:0 0 18px;font-size:14px;line-height:1.7;color:rgba(58,75,74,0.8);">
                You can check your status any time on the hackathon participant portal.
              </p>`;
}

/** Registration / waitlist email — matches the site's email template/branding. */
function buildRegistrationEmailHtml({ name, participantId, waitlisted = false }) {
  const participantUrl = `${SITE_URL}/hackathon/participant`;
  const contactUrl = `${SITE_URL}/contact?topic=hackathon`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="color-scheme" content="light" />
  <title>${waitlisted ? "CHBE Hackathon waitlist" : "CHBE Hackathon registration"}</title>
</head>
<body style="margin:0;padding:0;background-color:#fdf9ef;-webkit-text-size-adjust:100%;">
  <div style="display:none;max-height:0;overflow:hidden;mso-hide:all;">${waitlisted ? "You've been added to the CHBE Hackathon waitlist." : "You're registered for the CHBE Hackathon."}</div>
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color:#fdf9ef;">
    <tr>
      <td align="center" style="padding:32px 16px;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width:560px;background-color:#ffffff;border:1px solid rgba(58,75,74,0.15);">
          <tr>
            <td align="center" style="background-color:#3a4b4a;padding:28px 24px 24px;">
              <a href="${SITE_URL}" target="_blank" rel="noopener" style="text-decoration:none;">
                <img src="${SITE_URL}/logos/logo-text-white.png" alt="CHBE" width="168" style="display:block;width:168px;max-width:70%;height:auto;border:0;" />
              </a>
              <p style="margin:14px 0 0;font-family:Arial,Helvetica,sans-serif;font-size:11px;letter-spacing:0.18em;text-transform:uppercase;color:rgba(253,249,239,0.65);">UBC CHBE Council</p>
            </td>
          </tr>
          <tr><td style="height:4px;background-color:#72a691;font-size:0;line-height:0;">&nbsp;</td></tr>
          <tr>
            <td style="padding:36px 32px 8px;font-family:Arial,Helvetica,sans-serif;color:#3a4b4a;">
${waitlisted ? waitlistBodyHtml(name) : registeredBodyHtml(name, participantId)}
            </td>
          </tr>
          <tr>
            <td style="padding:0 32px 28px;font-family:Arial,Helvetica,sans-serif;color:#3a4b4a;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td style="background-color:#3a4b4a;">
                    <a href="${participantUrl}" target="_blank" rel="noopener" style="display:inline-block;padding:14px 22px;font-family:Arial,Helvetica,sans-serif;font-size:12px;font-weight:700;letter-spacing:0.14em;text-transform:uppercase;color:#fdf9ef;text-decoration:none;">Open participant portal</a>
                  </td>
                </tr>
              </table>
              <p style="margin:18px 0 0;font-size:14px;line-height:1.6;color:rgba(58,75,74,0.8);">
                Please keep an eye out for any announcements in your inbox.
              </p>
            </td>
          </tr>
          <tr>
            <td style="background-color:#f7f3e8;border-top:1px solid rgba(58,75,74,0.12);padding:20px 32px;">
              <p style="margin:0 0 6px;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.5;color:rgba(58,75,74,0.65);">UBC Chemical &amp; Biological Engineering Student Council</p>
              <p style="margin:0;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.5;">
                Questions? <a href="${contactUrl}" target="_blank" rel="noopener" style="color:#4a8550;text-decoration:underline;">Contact us</a>
                · <a href="${SITE_URL}" target="_blank" rel="noopener" style="color:#4a8550;text-decoration:underline;">ubcchbecouncil.com</a>
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

/** Queue confirmation emails (each recipient gets their own participant ID). */
async function sendRegistrationEmails(recipients) {
  if (!EMAIL_QUEUE_URL) {
    console.warn("EMAIL_QUEUE_URL unset — skipping registration emails.");
    return;
  }
  await Promise.all(
    recipients
      .filter(
        (r) =>
          looksLikeEmail(r?.email) &&
          (r.waitlisted === true || Number.isFinite(Number(r.participantId)))
      )
      .map(async (r) => {
        const participantId = Number(r.participantId);
        const waitlisted = r.waitlisted === true;
        const job = {
          to: String(r.email).trim().toLowerCase(),
          subject: waitlisted
            ? "You're on the waitlist — CHBE Hackathon"
            : `You're registered — CHBE Hackathon (ID #${participantId})`,
          html: buildRegistrationEmailHtml({ name: r.name, participantId, waitlisted }),
          source: SES_FROM,
        };
        if (Buffer.byteLength(JSON.stringify(job), "utf8") > 250 * 1024) {
          console.error("Registration email job too large; skipping", job.to);
          return;
        }
        await sqs.send(
          new SendMessageCommand({
            QueueUrl: EMAIL_QUEUE_URL,
            MessageBody: JSON.stringify(job),
            MessageGroupId: "ses",
            MessageDeduplicationId: randomUUID(),
          })
        );
      })
  );
}

/** Look up a confirmed Cognito user by email. Returns { sub, email, name } or null. */
async function findUserByEmail(email) {
  const normalized = String(email || "").trim().toLowerCase();
  if (!normalized) return null;
  const result = await cognito.send(
    new ListUsersCommand({
      UserPoolId: USER_POOL_ID,
      // Email is quoted to allow the exact-match filter.
      Filter: `email = "${normalized.replace(/"/g, '\\"')}"`,
      Limit: 5,
    })
  );
  const match = (result.Users || []).find((u) => {
    const attrs = Object.fromEntries(
      (u.Attributes || []).map((a) => [a.Name, a.Value])
    );
    return String(attrs.email || "").trim().toLowerCase() === normalized;
  });
  if (!match) return null;
  const attrs = Object.fromEntries(
    (match.Attributes || []).map((a) => [a.Name, a.Value])
  );
  return {
    sub: String(attrs.sub || match.Username || ""),
    email: String(attrs.email || normalized).trim().toLowerCase(),
    name: String(attrs.name || ""),
  };
}

async function getParticipant(userSub) {
  if (!userSub) return null;
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: { userSub } })
  );
  return res.Item || null;
}

/** Which capacity pool a participant record (or signup) belongs to. */
function poolFor(role, academicYear) {
  if (role === "first-year") return "first";
  if (academicYear === "2nd" || academicYear === "3rd") return academicYear;
  return "4th"; // 4th, 5th and "other"
}

/** Count confirmed (non-waitlisted) participants per pool. Table is small; a scan is fine. */
async function countConfirmed() {
  const counts = { first: 0, "2nd": 0, "3rd": 0, "4th": 0 };
  let ExclusiveStartKey;
  do {
    const page = await ddb.send(
      new ScanCommand({
        TableName: TABLE,
        ProjectionExpression: "userSub, #role, academicYear, waitlisted",
        ExpressionAttributeNames: { "#role": "role" },
        ExclusiveStartKey,
      })
    );
    for (const item of page.Items || []) {
      if (COUNTER_KEYS.has(String(item.userSub || ""))) continue;
      if (item.waitlisted === true) continue;
      counts[poolFor(item.role, item.academicYear)] += 1;
    }
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return counts;
}

/** Public availability: first-year team (pair) spots and combined upper-year spots. */
async function publicSpots() {
  const counts = await countConfirmed();
  const left = (pool) => Math.max(0, CAPACITY[pool] - counts[pool]);
  return {
    firstYearTeams: Math.floor(left("first") / 2),
    upperYear: left("2nd") + left("3rd") + left("4th"),
  };
}

/** True when `needed` more people fit in the pool. */
async function hasRoom(pool, needed) {
  const counts = await countConfirmed();
  return counts[pool] + needed <= CAPACITY[pool];
}

/**
 * Atomically allocate the next participant ID for a track.
 * @param {"upper"|"first"} track
 * @param {number} [count=1] how many consecutive IDs to reserve (first-year pairs use 2)
 * @returns {Promise<number>} the first ID in the reserved block
 */
async function allocateParticipantIds(track, count = 1) {
  const key = track === "first" ? COUNTER_KEY_FIRST : COUNTER_KEY_UPPER;
  const start = track === "first" ? PARTICIPANT_ID_FIRST_START : PARTICIPANT_ID_UPPER_START;
  const step = Math.max(1, Math.floor(Number(count)) || 1);
  const res = await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { userSub: key },
      UpdateExpression: "SET seq = if_not_exists(seq, :start) + :step",
      ExpressionAttributeValues: {
        ":start": start - 1,
        ":step": step,
      },
      ReturnValues: "UPDATED_NEW",
    })
  );
  // Counter now equals the last ID handed out; the first ID in this block is last - step + 1.
  return Number(res.Attributes?.seq) - step + 1;
}

/** Public shape returned to the browser for a participant record. */
function publicParticipant(item) {
  if (!item) return null;
  // Waitlisted users never see an ID (it would hint at their waitlist position).
  const waitlisted = item.waitlisted === true;
  return {
    participantId: waitlisted ? null : Number(item.participantId),
    role: item.role,
    name: item.name || "",
    email: item.email || "",
    studentNumber: item.studentNumber || "",
    academicYear: item.academicYear || "",
    academicYearOther: item.academicYearOther || "",
    isTeamLead: item.isTeamLead === true,
    waitlisted,
    teammate: item.teammateSub
      ? {
          name: item.teammateName || "",
          email: item.teammateEmail || "",
          studentNumber: item.teammateStudentNumber || "",
          participantId:
            !waitlisted && item.teammateParticipantId
              ? Number(item.teammateParticipantId)
              : null,
        }
      : null,
    createdAt: item.createdAt || "",
  };
}

function alreadyRegistered(existing) {
  return json(409, {
    error: existing.waitlisted
      ? "You are already on the waitlist."
      : `You have already signed up (participant ID #${existing.participantId}).`,
    code: "ALREADY_REGISTERED",
  });
}

async function handleMe(user) {
  const item = await getParticipant(user.sub);
  return json(200, { participant: publicParticipant(item) });
}

/**
 * Shared first-year partner validation.
 * Returns { ok:true, partner } or { ok:false, status, error }.
 */
async function checkPartner(user, partnerEmail) {
  if (!looksLikeEmail(partnerEmail)) {
    return {
      ok: false,
      status: 400,
      error: "Please enter a valid email for your partner.",
    };
  }
  if (partnerEmail === user.email) {
    return {
      ok: false,
      status: 400,
      error: "You cannot list yourself as your own partner.",
    };
  }

  const partner = await findUserByEmail(partnerEmail);
  if (!partner || !partner.sub) {
    return {
      ok: false,
      status: 404,
      error:
        "Your partner needs to create a CHBE account with this email before you can add them to your team.",
    };
  }
  if (partner.sub === user.sub) {
    return {
      ok: false,
      status: 400,
      error: "You cannot list yourself as your own partner.",
    };
  }

  const partnerRecord = await getParticipant(partner.sub);
  if (partnerRecord) {
    return {
      ok: false,
      status: 409,
      error: partnerRecord.waitlisted
        ? "Your partner is already on the waitlist."
        : `Your partner is already registered (participant ID #${partnerRecord.participantId}).`,
    };
  }

  return { ok: true, partner };
}

async function handleValidatePartner(event, user) {
  const body = parseBody(event);
  const partnerEmail = String(body.partnerEmail || "").trim().toLowerCase();

  const existing = await getParticipant(user.sub);
  if (existing) return alreadyRegistered(existing);

  const check = await checkPartner(user, partnerEmail);
  if (!check.ok) {
    return json(check.status, { error: check.error, code: "PARTNER_INVALID" });
  }
  return json(200, {
    ok: true,
    partner: { name: check.partner.name, email: check.partner.email },
  });
}

async function handleRegisterFirstYear(event, user) {
  if (!SIGNUP_ENABLED) {
    return json(503, {
      error: "Hackathon signups are currently closed.",
      code: "SIGNUP_CLOSED",
    });
  }
  if (REQUIRE_VERIFIED_EMAIL && !user.emailVerified) {
    return json(403, {
      error: "Please verify your email before signing up.",
      code: "EMAIL_UNVERIFIED",
    });
  }

  const body = parseBody(event);
  const studentNumber = normalizeStudentNumber(body.studentNumber);
  const partnerStudentNumber = normalizeStudentNumber(body.partnerStudentNumber);
  const partnerEmail = String(body.partnerEmail || "").trim().toLowerCase();

  if (studentNumber.length < 5 || studentNumber.length > 12) {
    return json(400, { error: "Please enter a valid student number." });
  }
  if (partnerStudentNumber.length < 5 || partnerStudentNumber.length > 12) {
    return json(400, { error: "Please enter a valid partner student number." });
  }

  const existing = await getParticipant(user.sub);
  if (existing) return alreadyRegistered(existing);

  const check = await checkPartner(user, partnerEmail);
  if (!check.ok) {
    return json(check.status, { error: check.error, code: "PARTNER_INVALID" });
  }
  const partner = check.partner;

  // Each first-year signup takes 2 spots; the pair is waitlisted together if full.
  const waitlisted = !(await hasRoom("first", 2));

  // Reserve two consecutive first-year IDs (e.g. 2001 + 2002 = same pair).
  // Waitlisted pairs get no IDs; they're assigned when an admin moves them to registered.
  const leadId = waitlisted ? undefined : await allocateParticipantIds("first", 2);
  const partnerId = waitlisted ? undefined : leadId + 1;
  const now = new Date().toISOString();

  const leadItem = {
    userSub: user.sub,
    participantId: leadId,
    role: "first-year",
    isTeamLead: true,
    waitlisted,
    name: user.name,
    email: user.email,
    studentNumber,
    teammateSub: partner.sub,
    teammateName: partner.name,
    teammateEmail: partner.email,
    teammateStudentNumber: partnerStudentNumber,
    teammateParticipantId: partnerId,
    createdAt: now,
    updatedAt: now,
  };
  const partnerItem = {
    userSub: partner.sub,
    participantId: partnerId,
    role: "first-year",
    isTeamLead: false,
    waitlisted,
    addedByPartner: true,
    name: partner.name,
    email: partner.email,
    studentNumber: partnerStudentNumber,
    teammateSub: user.sub,
    teammateName: user.name,
    teammateEmail: user.email,
    teammateStudentNumber: studentNumber,
    teammateParticipantId: leadId,
    createdAt: now,
    updatedAt: now,
  };

  try {
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: TABLE,
              Item: leadItem,
              ConditionExpression: "attribute_not_exists(userSub)",
            },
          },
          {
            Put: {
              TableName: TABLE,
              Item: partnerItem,
              ConditionExpression: "attribute_not_exists(userSub)",
            },
          },
        ],
      })
    );
  } catch (err) {
    const msg = String(err?.name || err?.message || "");
    if (msg.includes("ConditionalCheckFailed") || msg.includes("TransactionCanceled")) {
      return json(409, {
        error:
          "Either you or your partner was just signed up. Please refresh and try again.",
        code: "RACE_CONFLICT",
      });
    }
    console.error("First-year register failed", err);
    return json(500, { error: "Could not complete registration. Try again." });
  }

  try {
    await sendRegistrationEmails([
      { email: user.email, name: user.name, participantId: leadId, waitlisted },
      { email: partner.email, name: partner.name, participantId: partnerId, waitlisted },
    ]);
  } catch (err) {
    console.error("First-year confirmation email failed", err);
  }

  if (waitlisted) return json(201, { ok: true, waitlisted: true, role: "first-year" });
  return json(201, {
    ok: true,
    waitlisted: false,
    participantId: leadId,
    partnerParticipantId: partnerId,
    role: "first-year",
  });
}

async function handleRegisterUpperYear(event, user) {
  if (!SIGNUP_ENABLED) {
    return json(503, {
      error: "Hackathon signups are currently closed.",
      code: "SIGNUP_CLOSED",
    });
  }
  if (REQUIRE_VERIFIED_EMAIL && !user.emailVerified) {
    return json(403, {
      error: "Please verify your email before signing up.",
      code: "EMAIL_UNVERIFIED",
    });
  }

  const body = parseBody(event);
  const studentNumber = normalizeStudentNumber(body.studentNumber);
  const academicYear = String(body.academicYear || "").trim().toLowerCase();
  const academicYearOther = String(body.academicYearOther || "").trim().slice(0, 120);

  if (studentNumber.length < 5 || studentNumber.length > 12) {
    return json(400, { error: "Please enter a valid student number." });
  }
  if (!ACADEMIC_YEARS.includes(academicYear)) {
    return json(400, { error: "Please select your academic year." });
  }
  if (academicYear === "other" && !academicYearOther) {
    return json(400, { error: "Please describe your academic year." });
  }

  const existing = await getParticipant(user.sub);
  if (existing) return alreadyRegistered(existing);

  const waitlisted = !(await hasRoom(poolFor("upper-year", academicYear), 1));
  // Waitlisted signups get no ID until an admin moves them to registered.
  const participantId = waitlisted ? undefined : await allocateParticipantIds("upper", 1);
  const now = new Date().toISOString();

  const item = {
    userSub: user.sub,
    participantId,
    role: "upper-year",
    isTeamLead: true,
    waitlisted,
    name: user.name,
    email: user.email,
    studentNumber,
    academicYear,
    academicYearOther: academicYear === "other" ? academicYearOther : "",
    createdAt: now,
    updatedAt: now,
  };

  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: item,
        ConditionExpression: "attribute_not_exists(userSub)",
      })
    );
  } catch (err) {
    const msg = String(err?.name || err?.message || "");
    if (msg.includes("ConditionalCheckFailed")) {
      return json(409, {
        error: "You have already signed up.",
        code: "ALREADY_REGISTERED",
      });
    }
    console.error("Upper-year register failed", err);
    return json(500, { error: "Could not complete registration. Try again." });
  }

  try {
    await sendRegistrationEmails([
      { email: user.email, name: user.name, participantId, waitlisted },
    ]);
  } catch (err) {
    console.error("Upper-year confirmation email failed", err);
  }

  if (waitlisted) return json(201, { ok: true, waitlisted: true, role: "upper-year" });
  return json(201, { ok: true, waitlisted: false, participantId, role: "upper-year" });
}

export async function handler(event) {
  try {
    const method = (
      event?.requestContext?.http?.method ||
      event?.httpMethod ||
      "GET"
    ).toUpperCase();

    if (method === "OPTIONS") return json(204, {});

    const qs = event.queryStringParameters || {};

    if (method === "GET" && (qs.status === "1" || qs.status === "true")) {
      let spots = null;
      try {
        spots = await publicSpots();
      } catch (err) {
        console.error("Spot count failed", err);
      }
      return json(200, { signupEnabled: SIGNUP_ENABLED, spots });
    }

    if (method === "GET" && (qs.me === "1" || qs.me === "true")) {
      const user = await requireUser(event);
      return await handleMe(user);
    }

    if (method === "POST") {
      const user = await requireUser(event);
      const body = parseBody(event);
      const action = String(body.action || "").toLowerCase();
      if (action === "validate-partner")
        return await handleValidatePartner(event, user);
      if (action === "register-first-year")
        return await handleRegisterFirstYear(event, user);
      if (action === "register-upper-year")
        return await handleRegisterUpperYear(event, user);
      return json(400, { error: "Unknown action." });
    }

    return json(405, { error: "Method not allowed." });
  } catch (err) {
    const status = err?.status || 500;
    console.error(err);
    return json(status, { error: err?.message || "Server error." });
  }
}
