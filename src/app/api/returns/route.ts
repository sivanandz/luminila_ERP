/**
 * Trusted server boundary for credit-note (return) state changes.
 *
 * The returns screen writes credit_notes through src/lib/returns.ts, and the
 * "is this transition legal?" checks live in the browser. A caller can skip
 * them by talking to PocketBase directly, so this route re-checks the
 * transition against the stored record, enforces the tenant, and requires the
 * caller's role to grant return write authority before writing.
 *
 * Actions: approve | refund | exchange | cancel | create
 */
import { NextRequest, NextResponse } from "next/server";
import { authenticateOperator, hasCapability } from "@/lib/api-auth";
import { isSingleAccountMode } from "@/lib/deployment-mode";
import { generateCreditNoteNumber } from "@/lib/returns";
import { isTransitionAllowed, transitionError, transitionTarget, type ReturnAction } from "@/lib/returns-transitions";

const ACTIONS: ReturnAction[] = ["approve", "refund", "exchange", "cancel", "create"];

export async function POST(req: NextRequest) {
    try {
        const body = (await req.json().catch(() => ({}))) as {
            action?: string;
            creditNoteId?: string;
            accountEmail?: string;
            patch?: Record<string, unknown>;
        };
        const action = String(body.action || "") as ReturnAction;
        if (!ACTIONS.includes(action)) {
            return NextResponse.json({ success: false, error: "Invalid return action" }, { status: 400 });
        }

        // A staff token authenticates as a user; a superuser is allowed too.
        const session = await authenticateOperator(req, body.accountEmail);
        if (!session.ok || !session.client) {
            return NextResponse.json(
                { success: false, error: session.error || "Unauthorized: Invalid or expired operator session." },
                { status: session.status || 401 }
            );
        }
        if (
            body.accountEmail &&
            !isSingleAccountMode() &&
            session.email?.trim().toLowerCase() !== body.accountEmail.trim().toLowerCase() &&
            !session.isSuperuser
        ) {
            return NextResponse.json({ success: false, error: "Session does not belong to the requested account." }, { status: 403 });
        }

        // Write authority: the role must grant sales:update (returns are sales
        // documents). Reads are not enough, so a Viewer is refused here even if
        // it can read the note.
        if (!(await hasCapability(session, "sales", "update"))) {
            return NextResponse.json({ success: false, error: "Missing sales:update capability." }, { status: 403 });
        }

        const client = session.client;
        const tenant = String(session.accountEmail || session.email || "").trim().toLowerCase();

        if (action === "create") {
            const patch = body.patch || {};
            const accountEmail = String(patch.account_email || tenant).trim().toLowerCase();
            if (!accountEmail || (tenant && accountEmail !== tenant)) {
                return NextResponse.json({ success: false, error: "Cannot create a return for another account." }, { status: 403 });
            }
            const record = await client.collection("credit_notes").create({
                status: "pending",
                credit_note_number: await generateCreditNoteNumber(),
                ...patch,
                account_email: accountEmail,
            });
            return NextResponse.json({ success: true, record });
        }

        const id = String(body.creditNoteId || "").trim();
        if (!id) {
            return NextResponse.json({ success: false, error: "creditNoteId is required" }, { status: 400 });
        }
        const note = await client
            .collection("credit_notes")
            .getOne<{ id: string; status?: string; account_email?: string }>(id)
            .catch(() => null);
        if (!note) {
            return NextResponse.json({ success: false, error: "Return not found." }, { status: 404 });
        }
        const owner = String(note.account_email || "").trim().toLowerCase();
        if (owner && tenant && owner !== tenant) {
            return NextResponse.json({ success: false, error: "Return does not belong to this store." }, { status: 404 });
        }

        if (!isTransitionAllowed(action, note.status)) {
            return NextResponse.json({ success: false, error: transitionError(action, note.status) }, { status: 409 });
        }

        const target = transitionTarget(action);
        const patch = { ...(body.patch || {}) };
        // The server owns the state transition; a caller may only add the
        // settlement metadata that matches it.
        delete patch.status;
        delete patch.account_email;
        if (action === "refund" || action === "exchange") {
            patch.refunded_at = patch.refunded_at || new Date().toISOString();
        }
        if (target) patch.status = target;

        const record = await client.collection("credit_notes").update(id, patch);
        return NextResponse.json({ success: true, record });
    } catch (err: unknown) {
        console.error("[Returns API Error]:", err);
        const message = err instanceof Error ? err.message : "Internal return error";
        return NextResponse.json({ success: false, error: message }, { status: 500 });
    }
}
