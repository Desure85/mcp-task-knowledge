import { describe, expect, it } from 'vitest';
import { matchRouteTable, type RouteRow } from '../code/code-index.js';

const TABLE: RouteRow[] = [
  { method: 'GET', path: 'billing/plans', route: 'billing/default/plans', handler: 'api\\modules\\billing\\controllers::DefaultController::actionPlans' },
  { method: 'POST', path: 'billing/checkout', route: 'billing/default/checkout', handler: 'api\\modules\\billing\\controllers::DefaultController::actionCheckout' },
  { method: 'GET', path: 'billing/checkout', route: 'billing/default/checkout-info', handler: 'api\\modules\\billing\\controllers::DefaultController::actionCheckoutInfo' },
  { method: '', path: 'pricing', route: 'landing/default/pricing', handler: 'app\\modules\\landing\\controllers::DefaultController::actionPricing' },
];

describe('matchRouteTable (code_path from a route)', () => {
  it('matches an exact METHOD path and a bare path', () => {
    expect(matchRouteTable(TABLE, 'POST billing/checkout')).toEqual({ kind: 'one', row: TABLE[1] });
    expect(matchRouteTable(TABLE, 'pricing')).toEqual({ kind: 'one', row: TABLE[3] });
  });

  it('ignores a leading slash, a full URL and a trailing slash', () => {
    expect(matchRouteTable(TABLE, '/pricing/')).toEqual({ kind: 'one', row: TABLE[3] });
    expect(matchRouteTable(TABLE, 'https://api.albato.ru/pricing')).toEqual({ kind: 'one', row: TABLE[3] });
  });

  it('falls back to a partial match when nothing is exact', () => {
    expect(matchRouteTable(TABLE, 'billing/pla')).toEqual({ kind: 'one', row: TABLE[0] });
  });

  it('reports equal candidates as ambiguous instead of picking one', () => {
    // `GET billing/checkout` and `POST billing/checkout` tie: the bare path is not an exact METHOD
    // match, so the answer must ask for the method rather than start a walk from a guess.
    const match = matchRouteTable(TABLE, 'billing/checkout');
    expect(match.kind).toBe('ambiguous');
    expect(match.kind === 'ambiguous' && match.candidates.length).toBe(2);
  });

  it('is empty for an unknown route and for an empty query', () => {
    expect(matchRouteTable(TABLE, 'no/such/route')).toEqual({ kind: 'none' });
    expect(matchRouteTable(TABLE, '   ')).toEqual({ kind: 'none' });
    expect(matchRouteTable([], 'pricing')).toEqual({ kind: 'none' });
  });
});
