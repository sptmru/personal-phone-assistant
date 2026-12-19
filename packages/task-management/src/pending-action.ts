export type DialParameters = {
	number: string;
	trunk: string;
	maxDurationSeconds: number;
};

export type ActionState =
	"PENDING" | "APPROVED" | "REJECTED" | "EXPIRED" | "CANCELLED" | "CONSUMED";

export function approvalJobKey(taskId: string, actionId: string) {
	return `task:${taskId}:approve:${actionId}`;
}
