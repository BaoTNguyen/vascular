import type { PulseClient, PulseSeatRow } from "./pulse.ts";

export type SeatSelectionResult =
	| { ok: true; seat: PulseSeatRow }
	| { ok: false; reason: string; earliestResetAt: string | null };

export async function selectSeat(
	pulse: PulseClient,
	fallbackChain: string[],
	maxConcurrencyBySeat: Record<string, number> = {},
	utilizationCeiling = 0.9,
): Promise<SeatSelectionResult> {
	const seats = await pulse.listSeats();
	const byId = new Map(seats.map((s) => [s.seat_id, s]));
	let earliestReset: string | null = null;

	for (const seatId of fallbackChain) {
		const seat = byId.get(seatId);
		if (!seat) continue;
		if (seat.resets_at && (!earliestReset || seat.resets_at < earliestReset)) {
			earliestReset = seat.resets_at;
		}
		const cap = maxConcurrencyBySeat[seatId] ?? 10;
		const util = seat.utilization ?? 0;
		if (seat.status === "ready" && util < utilizationCeiling && seat.active_runs < cap) {
			return { ok: true, seat };
		}
	}
	return {
		ok: false,
		reason: "all seats in fallback chain are unavailable or at quota",
		earliestResetAt: earliestReset,
	};
}
