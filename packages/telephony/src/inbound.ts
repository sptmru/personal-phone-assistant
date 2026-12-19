import type { Webhook } from "standardwebhooks";
import { z } from "zod";

const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const envelope = z.object({ id: identifier, type: z.string() });
const headerList = z
	.array(z.object({ name: z.string(), value: z.string() }))
	.max(128);
const invite = z.object({ session_id: identifier, sip_headers: headerList });

export type IncomingCall = {
	eventId: string;
	deliveryId: string;
	sessionId: string;
	did?: string;
	caller?: string;
};

export type InboundRoute = {
	did: string;
	trunk: string;
	mode: "assistant" | "task" | "owner" | "reject";
};
export type InboundDecision =
	| { action: "reject"; status: 404 | 480 | 486 | 603; reason: string }
	| { action: "accept"; route: InboundRoute };

function headerNumber(headers: z.infer<typeof headerList>, name: string) {
	const values = headers.filter((header) => header.name.toLowerCase() === name);
	if (values.length !== 1) return;
	const value = values[0].value.trim();
	// Require a single SIP address. The digits must belong to its URI user part.
	const address =
		/^(?:"(?:[^"\\]|\\.)*"\s*|[^"<>\r\n,]*\s*)?<([^<>\r\n]+)>[;\w=. -]*$/.exec(
			value,
		)?.[1] ?? value;
	return /^sips?:(\+[1-9]\d{6,14})@[a-z\d.-]+(?::\d+)?(?:;[\w=-]+)*$/i.exec(
		address,
	)?.[1];
}

export function verifyIncoming(
	verifier: Webhook,
	body: Buffer,
	headers: Record<string, string | string[] | undefined>,
): IncomingCall | undefined {
	const signature = z
		.object({
			"webhook-id": identifier,
			"webhook-timestamp": z.string().regex(/^\d{1,12}$/),
			"webhook-signature": z.string().min(1),
		})
		.parse(headers);
	const payload: unknown = verifier.verify(body, signature);
	const event = envelope.parse(payload);
	if (
		event.type !== "live.transport.incoming" &&
		event.type !== "live.call.incoming"
	)
		return;
	const transport = z
		.object({ data: z.object({ type: z.string().optional() }) })
		.parse(payload).data.type;
	if (event.type === "live.transport.incoming" && transport === undefined)
		throw new Error("Missing transport type");
	if (transport !== undefined && transport !== "sip") return;
	const data = z.object({ data: invite }).parse(payload).data;
	return {
		eventId: event.id,
		deliveryId: signature["webhook-id"],
		sessionId: data.session_id,
		// Twilio Origination sends the dialed DID in Diversion. When present it must be unambiguous.
		did: headerNumber(
			data.sip_headers,
			data.sip_headers.some(
				(header) => header.name.toLowerCase() === "diversion",
			)
				? "diversion"
				: "to",
		),
		caller: headerNumber(data.sip_headers, "from"),
	};
}

export function inboundDecision(
	call: IncomingCall,
	routes: readonly InboundRoute[],
	allowedCallers: readonly string[] | null,
	ownerCallers: readonly string[] = [],
): InboundDecision {
	const route = routes.find(({ did }) => did === call.did);
	if (!route) return { action: "reject", status: 404, reason: "UNKNOWN_DID" };
	if (route.mode === "reject")
		return { action: "reject", status: 603, reason: "ROUTE_REJECTED" };
	if (
		allowedCallers &&
		(!call.caller || !allowedCallers.includes(call.caller))
	) {
		return { action: "reject", status: 603, reason: "CALLER_NOT_ALLOWED" };
	}
	if (
		route.mode === "owner" &&
		(!call.caller || !ownerCallers.includes(call.caller))
	)
		return {
			action: "reject",
			status: 603,
			reason: "OWNER_CALLER_NOT_ALLOWED",
		};
	return { action: "accept", route };
}
