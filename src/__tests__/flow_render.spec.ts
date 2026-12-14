import { describe, expect, it } from 'vitest';
import { renderFlow } from '../code/code-text.js';

const hop = (name: string, line: number, extra: Record<string, unknown> = {}) => ({
  qualifiedName: name,
  kind: 'method',
  file: 'common/models/x.php',
  line,
  fanIn: 0,
  ...extra,
});

describe('renderFlow (code_path answer)', () => {
  it('prints the route, the entry and a path that ends at an async boundary', () => {
    const text = renderFlow({
      route: 'POST billing/checkout → billing/default/checkout',
      from: hop('api\\modules\\billing\\controllers::DefaultController::actionCheckout', 378),
      paths: [{ reached: false, hops: [hop('api\\modules\\billing\\controllers::DefaultController::actionCheckout', 378), hop('common\\models\\billing\\user::Order::createDirectOrder', 92, { boundary: 'async hop', ends: true })] }],
      ends: [hop('common\\models\\billing\\user::Order::createDirectOrder', 92, { boundary: 'async hop' })],
    });
    expect(text).toContain('route: POST billing/checkout → billing/default/checkout');
    expect(text).toContain('flow from: api\\modules\\billing\\controllers::DefaultController::actionCheckout — common/models/x.php:378');
    expect(text).toContain('path 1 (2 hops)');
    expect(text).toContain('[async: async hop, graph ends here]');
    expect(text).toContain('ends where the graph cannot see further');
  });

  it('lists first-level calls when no single path was found', () => {
    const text = renderFlow({
      from: hop('a::B::c', 1),
      paths: [],
      calls: [hop('a::B::d', 2), hop('a::B::e', 3, { boundary: 'queue/job' })],
      ends: [],
    });
    expect(text).toContain('calls from the entry');
    expect(text).toContain('a::B::d — common/models/x.php:2');
    expect(text).toContain('[async: queue/job]');
  });

  it('keeps the honest gap when the target was not reached, and still shows where the calls stop', () => {
    const text = renderFlow({
      from: hop('a::B::c', 1),
      unavailable: 'the walk did not reach X within 8 hops',
      ends: [hop('a::B::d', 2)],
    });
    expect(text).toContain('the walk did not reach X within 8 hops');
    expect(text).toContain('where the calls the index sees stop:');
    expect(text).toContain('a::B::d — common/models/x.php:2');
  });

  it('says so when the index has no route nodes', () => {
    const text = renderFlow({ unavailable: "no route nodes in this project's index", ends: [] });
    expect(text).toBe("no route nodes in this project's index");
  });
});
