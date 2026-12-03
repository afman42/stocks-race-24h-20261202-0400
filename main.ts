// Equal-weight tranche buy-and-hold; all amounts use the SDK's integer units.
import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const TRANCHES = 6;
const INTERVAL = 30;
const SLIPPAGE = 100;
let peak = 0n;
let tranche: bigint | null = null;
let halted = false;
const counts = new Map<string, number>();
const banned = new Set<string>();
const pending = new Map<string, string>();

await runBars({
  onBatch(state, batch) {
    // Count actual fills, allowing a rejected tranche to retry next scheduled batch.
    for (const fill of batch.fills) {
      const symbol = pending.get(fill.client_id);
      if (symbol !== undefined) {
        if (fill.status === 'filled') counts.set(symbol, (counts.get(symbol) ?? 0) + 1);
        pending.delete(fill.client_id);
      }
    }
    if (state.equity > peak) peak = state.equity;
    if (state.warmingUp) return [];
    if (tranche === null) {
      const totalInvest = state.equity * 95n / 100n;
      tranche = totalInvest / 24n;
    }

    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const sell = (symbol: string, qty: bigint) => {
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE });
    };

    // A portfolio stop latches: liquidate remaining positions across capped batches.
    if (state.equity * 10000n <= peak * 9600n) halted = true;
    if (halted) {
      for (const { symbol } of state.hello.symbols) {
        const position = state.positions.get(symbol);
        if (position && position.qty > 0n && orders.length < caps.max_orders_per_bar) {
          sell(symbol, position.qty);
        }
      }
      return orders;
    }

    // A stopped symbol stays banned; retry a rejected liquidation on later batches.
    for (const { symbol } of state.hello.symbols) {
      const position = state.positions.get(symbol);
      if (!position || position.qty <= 0n) continue;
      if (state.value(symbol, position.qty) * 10000n <= position.cost * 9400n) {
        banned.add(symbol);
      }
      if (banned.has(symbol) && orders.length < caps.max_orders_per_bar) {
        sell(symbol, position.qty);
      }
    }
    if (orders.length > 0) return orders;

    // One tranche per symbol per scheduled batch, starting at the warm-up boundary.
    if ((state.seq - state.warmupBars) % INTERVAL !== 0) return [];
    const minimum = BigInt(state.hello.fees.min_notional_quote_units);
    const fresh = new Set(batch.bars.map(bar => bar.symbol));
    const slots = new Set([...state.positions].filter(([, p]) => p.qty > 0n).map(([s]) => s));
    let cashLeft = state.cash;
    for (const { symbol } of state.hello.symbols) {
      if (orders.length >= caps.max_orders_per_bar) break;
      if (banned.has(symbol) || (counts.get(symbol) ?? 0) >= TRANCHES) continue;
      if (!fresh.has(symbol) || state.close(symbol) === null) continue;
      if (!slots.has(symbol) && slots.size >= caps.max_open_positions) continue;
      let amount = tranche;
      const room = state.weightRoom(symbol);
      if (room < amount) amount = room;
      if (cashLeft < amount) amount = cashLeft;
      if (amount <= 0n || amount < minimum) continue;
      const client_id = state.clientId();
      orders.push({ side: 'buy', client_id, symbol, notional_quote_units: amount,
        max_slippage_bps: SLIPPAGE });
      pending.set(client_id, symbol);
      cashLeft -= amount;
      slots.add(symbol);
    }
    return orders;
  },
});
