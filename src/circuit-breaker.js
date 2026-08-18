// circuit-breaker.js — Prevents hammering a failing upstream API
//
// WHY A CIRCUIT BREAKER:
// If the upstream API is down or rate-limiting us, retrying every request
// just makes things worse (for us and for them). A circuit breaker
// "trips open" after N consecutive failures, stops all requests for a
// cooldown period, then lets one test request through (HALF_OPEN).
// If that succeeds, we resume normal operation. If not, we wait again.
//
// WHY HAND-WRITTEN (no opossum or similar library):
// The state machine is 3 states and ~50 lines of logic. A library would
// add a dependency and abstraction layer that's harder to explain in an
// interview than the actual code.
//
// STATE MACHINE:
//   CLOSED (normal) --[5 failures]--> OPEN (stop all calls)
//   OPEN --[5 min cooldown]--> HALF_OPEN (try one call)
//   HALF_OPEN --[success]--> CLOSED
//   HALF_OPEN --[failure]--> OPEN

const STATES = {
  CLOSED: 'CLOSED',       // Normal operation — requests flow through
  OPEN: 'OPEN',           // Broken — all requests are blocked
  HALF_OPEN: 'HALF_OPEN', // Testing — allow one request to check recovery
};

class CircuitBreaker {
  constructor(options = {}) {
    // How many consecutive failures before we trip open
    this.failureThreshold = options.failureThreshold || 5;

    // How long to stay open before trying a test request (ms)
    this.cooldownMs = options.cooldownMs || 5 * 60 * 1000; // 5 minutes

    // Current state
    this.state = STATES.CLOSED;

    // Counter of consecutive failures (resets on success)
    this.failureCount = 0;

    // Timestamp when we entered OPEN state (used to calculate cooldown)
    this.openedAt = null;

    // Log for observability — recent state transitions
    this.transitionLog = [];
  }

  /**
   * Check if a request is allowed to proceed.
   * Returns true if the caller should make the request, false if blocked.
   */
  canRequest() {
    if (this.state === STATES.CLOSED) {
      return true;
    }

    if (this.state === STATES.OPEN) {
      // Check if cooldown has elapsed
      const elapsed = Date.now() - this.openedAt;
      if (elapsed >= this.cooldownMs) {
        this._transition(STATES.HALF_OPEN);
        return true; // Allow one test request
      }
      return false; // Still in cooldown
    }

    if (this.state === STATES.HALF_OPEN) {
      // In HALF_OPEN, we've already allowed one request.
      // Block additional requests until the test resolves.
      return false;
    }

    return false;
  }

  /**
   * Call this after a successful request.
   * Resets failure count and closes the circuit if it was half-open.
   */
  onSuccess() {
    if (this.state === STATES.HALF_OPEN) {
      this._transition(STATES.CLOSED);
    }
    this.failureCount = 0;
  }

  /**
   * Call this after a failed request.
   * Increments failure count and may trip the circuit open.
   */
  onFailure() {
    this.failureCount++;

    if (this.state === STATES.HALF_OPEN) {
      // Test request failed — go back to OPEN
      this._transition(STATES.OPEN);
      return;
    }

    if (this.failureCount >= this.failureThreshold) {
      this._transition(STATES.OPEN);
    }
  }

  /**
   * Returns current state for the /api/status endpoint.
   */
  getStatus() {
    return {
      state: this.state,
      failureCount: this.failureCount,
      failureThreshold: this.failureThreshold,
      openedAt: this.openedAt ? new Date(this.openedAt).toISOString() : null,
      recentTransitions: this.transitionLog.slice(-10),
    };
  }

  // --- Private ---

  _transition(newState) {
    const oldState = this.state;
    this.state = newState;

    if (newState === STATES.OPEN) {
      this.openedAt = Date.now();
    }

    if (newState === STATES.CLOSED) {
      this.failureCount = 0;
      this.openedAt = null;
    }

    const entry = {
      from: oldState,
      to: newState,
      timestamp: new Date().toISOString(),
    };

    this.transitionLog.push(entry);
    // Keep log bounded
    if (this.transitionLog.length > 50) {
      this.transitionLog = this.transitionLog.slice(-50);
    }

    console.log(`[circuit-breaker] ${oldState} → ${newState}`);
  }
}

module.exports = { CircuitBreaker, STATES };
