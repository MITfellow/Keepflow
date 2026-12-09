/**
 * Policy engine (M5 kernel, pure): decides allow / deny /
 * needs_approval for a requested agent action.
 *
 * Precedence (highest first):
 *   1. kill switch on                    → deny (kill_switch_active)
 *   2. no matching active grant          → deny (no_matching_grant)   [deny by default]
 *   3. frozen grant diverged             → needs_approval (frozen_grant_changed)
 *   4. injection flags present           → needs_approval (injection_flagged)
 *   5. alwaysRequiresApproval or high    → needs_approval (always_requires_approval)
 *   6. spend cap exceeded                → needs_approval (spend_cap_exceeded)
 *   7. approval mode: ask_every_time     → needs_approval (approval_mode)
 *      approval mode: ask_risky + risk≠low → needs_approval (approval_mode)
 *   8. otherwise                         → allow (granted)
 *
 * The engine is pure and deterministic: same input → same decision.
 * Property tests pin these invariants; mutation testing targets ≥80%.
 */
// @ts-nocheck
function stryNS_9fa48() {
  var g = typeof globalThis === 'object' && globalThis && globalThis.Math === Math && globalThis || new Function("return this")();
  var ns = g.__stryker__ || (g.__stryker__ = {});
  if (ns.activeMutant === undefined && g.process && g.process.env && g.process.env.__STRYKER_ACTIVE_MUTANT__) {
    ns.activeMutant = g.process.env.__STRYKER_ACTIVE_MUTANT__;
  }
  function retrieveNS() {
    return ns;
  }
  stryNS_9fa48 = retrieveNS;
  return retrieveNS();
}
stryNS_9fa48();
function stryCov_9fa48() {
  var ns = stryNS_9fa48();
  var cov = ns.mutantCoverage || (ns.mutantCoverage = {
    static: {},
    perTest: {}
  });
  function cover() {
    var c = cov.static;
    if (ns.currentTestId) {
      c = cov.perTest[ns.currentTestId] = cov.perTest[ns.currentTestId] || {};
    }
    var a = arguments;
    for (var i = 0; i < a.length; i++) {
      c[a[i]] = (c[a[i]] || 0) + 1;
    }
  }
  stryCov_9fa48 = cover;
  cover.apply(null, arguments);
}
function stryMutAct_9fa48(id) {
  var ns = stryNS_9fa48();
  function isActive(id) {
    if (ns.activeMutant === id) {
      if (ns.hitCount !== void 0 && ++ns.hitCount > ns.hitLimit) {
        throw new Error('Stryker: Hit count limit reached (' + ns.hitCount + ')');
      }
      return true;
    }
    return false;
  }
  stryMutAct_9fa48 = isActive;
  return isActive(id);
}
export type Risk = "low" | "medium" | "high";
export type ApprovalMode = "ask_every_time" | "ask_risky" | "autonomous";
export type Outcome = "allow" | "deny" | "needs_approval";
export interface GrantSnapshot {
  scope: string;
  resourcePattern: string;
  risk: string;
}
export interface Grant {
  id: string;
  scope: string;
  resourcePattern: string;
  risk: string;
  state: "active" | "revoked" | string;
  frozen?: boolean;
  frozenSnapshot?: GrantSnapshot | null;
}
export interface PolicyRequest {
  scope: string;
  resourcePattern: string;
  risk: Risk;
  alwaysRequiresApproval?: boolean;
  costMinor?: number;
  spendCapMinor?: number | null;
  /** Untrusted text attached to the request (agent output, fetched
   *  content). Pre-scanned by the injection scanner; flags here force
   *  approval even for otherwise-allowed actions. */
  injectionFlagCount?: number;
}
export interface PolicyContext {
  killSwitchEnabled: boolean;
  approvalMode: ApprovalMode;
  grants: Grant[];
  request: PolicyRequest;
}
export interface Decision {
  outcome: Outcome;
  code: string;
  reasons: string[];
  matchedGrantId?: string;
}

/** Scope match: exact, or trailing `.*` / `*` prefix wildcard. */
export function scopeMatches(grantedScope: string, requestedScope: string): boolean {
  if (stryMutAct_9fa48("0")) {
    {}
  } else {
    stryCov_9fa48("0");
    if (stryMutAct_9fa48("3") ? grantedScope !== requestedScope : stryMutAct_9fa48("2") ? false : stryMutAct_9fa48("1") ? true : (stryCov_9fa48("1", "2", "3"), grantedScope === requestedScope)) return stryMutAct_9fa48("4") ? false : (stryCov_9fa48("4"), true);
    if (stryMutAct_9fa48("7") ? grantedScope.startsWith(".*") : stryMutAct_9fa48("6") ? false : stryMutAct_9fa48("5") ? true : (stryCov_9fa48("5", "6", "7"), grantedScope.endsWith(stryMutAct_9fa48("8") ? "" : (stryCov_9fa48("8"), ".*")))) {
      if (stryMutAct_9fa48("9")) {
        {}
      } else {
        stryCov_9fa48("9");
        return stryMutAct_9fa48("10") ? requestedScope.endsWith(grantedScope.slice(0, -1)) : (stryCov_9fa48("10"), requestedScope.startsWith(stryMutAct_9fa48("11") ? grantedScope : (stryCov_9fa48("11"), grantedScope.slice(0, stryMutAct_9fa48("12") ? +1 : (stryCov_9fa48("12"), -1)))));
      }
    }
    if (stryMutAct_9fa48("15") ? grantedScope.startsWith("*") : stryMutAct_9fa48("14") ? false : stryMutAct_9fa48("13") ? true : (stryCov_9fa48("13", "14", "15"), grantedScope.endsWith(stryMutAct_9fa48("16") ? "" : (stryCov_9fa48("16"), "*")))) {
      if (stryMutAct_9fa48("17")) {
        {}
      } else {
        stryCov_9fa48("17");
        return stryMutAct_9fa48("18") ? requestedScope.endsWith(grantedScope.slice(0, -1)) : (stryCov_9fa48("18"), requestedScope.startsWith(stryMutAct_9fa48("19") ? grantedScope : (stryCov_9fa48("19"), grantedScope.slice(0, stryMutAct_9fa48("20") ? +1 : (stryCov_9fa48("20"), -1)))));
      }
    }
    return stryMutAct_9fa48("21") ? true : (stryCov_9fa48("21"), false);
  }
}

/** Resource match: exact, `*` (all), or trailing-`*` prefix. */
export function resourceMatches(grantedPattern: string, requested: string): boolean {
  if (stryMutAct_9fa48("22")) {
    {}
  } else {
    stryCov_9fa48("22");
    if (stryMutAct_9fa48("25") ? grantedPattern !== "*" : stryMutAct_9fa48("24") ? false : stryMutAct_9fa48("23") ? true : (stryCov_9fa48("23", "24", "25"), grantedPattern === (stryMutAct_9fa48("26") ? "" : (stryCov_9fa48("26"), "*")))) return stryMutAct_9fa48("27") ? false : (stryCov_9fa48("27"), true);
    if (stryMutAct_9fa48("30") ? grantedPattern !== requested : stryMutAct_9fa48("29") ? false : stryMutAct_9fa48("28") ? true : (stryCov_9fa48("28", "29", "30"), grantedPattern === requested)) return stryMutAct_9fa48("31") ? false : (stryCov_9fa48("31"), true);
    if (stryMutAct_9fa48("34") ? grantedPattern.startsWith("*") : stryMutAct_9fa48("33") ? false : stryMutAct_9fa48("32") ? true : (stryCov_9fa48("32", "33", "34"), grantedPattern.endsWith(stryMutAct_9fa48("35") ? "" : (stryCov_9fa48("35"), "*")))) {
      if (stryMutAct_9fa48("36")) {
        {}
      } else {
        stryCov_9fa48("36");
        return stryMutAct_9fa48("37") ? requested.endsWith(grantedPattern.slice(0, -1)) : (stryCov_9fa48("37"), requested.startsWith(stryMutAct_9fa48("38") ? grantedPattern : (stryCov_9fa48("38"), grantedPattern.slice(0, stryMutAct_9fa48("39") ? +1 : (stryCov_9fa48("39"), -1)))));
      }
    }
    return stryMutAct_9fa48("40") ? true : (stryCov_9fa48("40"), false);
  }
}
export function findMatchingGrant(grants: Grant[], req: PolicyRequest): Grant | undefined {
  if (stryMutAct_9fa48("41")) {
    {}
  } else {
    stryCov_9fa48("41");
    return grants.find(stryMutAct_9fa48("42") ? () => undefined : (stryCov_9fa48("42"), g => stryMutAct_9fa48("45") ? g.state === "active" && scopeMatches(g.scope, req.scope) || resourceMatches(g.resourcePattern, req.resourcePattern) : stryMutAct_9fa48("44") ? false : stryMutAct_9fa48("43") ? true : (stryCov_9fa48("43", "44", "45"), (stryMutAct_9fa48("47") ? g.state === "active" || scopeMatches(g.scope, req.scope) : stryMutAct_9fa48("46") ? true : (stryCov_9fa48("46", "47"), (stryMutAct_9fa48("49") ? g.state !== "active" : stryMutAct_9fa48("48") ? true : (stryCov_9fa48("48", "49"), g.state === (stryMutAct_9fa48("50") ? "" : (stryCov_9fa48("50"), "active")))) && scopeMatches(g.scope, req.scope))) && resourceMatches(g.resourcePattern, req.resourcePattern))));
  }
}
export function decide(ctx: PolicyContext): Decision {
  if (stryMutAct_9fa48("51")) {
    {}
  } else {
    stryCov_9fa48("51");
    const {
      request
    } = ctx;
    if (stryMutAct_9fa48("53") ? false : stryMutAct_9fa48("52") ? true : (stryCov_9fa48("52", "53"), ctx.killSwitchEnabled)) {
      if (stryMutAct_9fa48("54")) {
        {}
      } else {
        stryCov_9fa48("54");
        return stryMutAct_9fa48("55") ? {} : (stryCov_9fa48("55"), {
          outcome: stryMutAct_9fa48("56") ? "" : (stryCov_9fa48("56"), "deny"),
          code: stryMutAct_9fa48("57") ? "" : (stryCov_9fa48("57"), "kill_switch_active"),
          reasons: stryMutAct_9fa48("58") ? [] : (stryCov_9fa48("58"), [stryMutAct_9fa48("59") ? "" : (stryCov_9fa48("59"), "Workspace kill switch is on — all agent actions are stopped.")])
        });
      }
    }
    const grant = findMatchingGrant(ctx.grants, request);
    if (stryMutAct_9fa48("62") ? false : stryMutAct_9fa48("61") ? true : stryMutAct_9fa48("60") ? grant : (stryCov_9fa48("60", "61", "62"), !grant)) {
      if (stryMutAct_9fa48("63")) {
        {}
      } else {
        stryCov_9fa48("63");
        return stryMutAct_9fa48("64") ? {} : (stryCov_9fa48("64"), {
          outcome: stryMutAct_9fa48("65") ? "" : (stryCov_9fa48("65"), "deny"),
          code: stryMutAct_9fa48("66") ? "" : (stryCov_9fa48("66"), "no_matching_grant"),
          reasons: stryMutAct_9fa48("67") ? [] : (stryCov_9fa48("67"), [stryMutAct_9fa48("68") ? `` : (stryCov_9fa48("68"), `No active grant covers ${request.scope} on ${request.resourcePattern}. Deny by default.`)])
        });
      }
    }
    if (stryMutAct_9fa48("71") ? grant.frozen || grant.frozenSnapshot : stryMutAct_9fa48("70") ? false : stryMutAct_9fa48("69") ? true : (stryCov_9fa48("69", "70", "71"), grant.frozen && grant.frozenSnapshot)) {
      if (stryMutAct_9fa48("72")) {
        {}
      } else {
        stryCov_9fa48("72");
        const snap = grant.frozenSnapshot;
        if (stryMutAct_9fa48("75") ? (snap.scope !== grant.scope || snap.resourcePattern !== grant.resourcePattern || snap.risk !== grant.risk || snap.scope !== request.scope) && snap.risk !== request.risk : stryMutAct_9fa48("74") ? false : stryMutAct_9fa48("73") ? true : (stryCov_9fa48("73", "74", "75"), (stryMutAct_9fa48("77") ? (snap.scope !== grant.scope || snap.resourcePattern !== grant.resourcePattern || snap.risk !== grant.risk) && snap.scope !== request.scope : stryMutAct_9fa48("76") ? false : (stryCov_9fa48("76", "77"), (stryMutAct_9fa48("79") ? (snap.scope !== grant.scope || snap.resourcePattern !== grant.resourcePattern) && snap.risk !== grant.risk : stryMutAct_9fa48("78") ? false : (stryCov_9fa48("78", "79"), (stryMutAct_9fa48("81") ? snap.scope !== grant.scope && snap.resourcePattern !== grant.resourcePattern : stryMutAct_9fa48("80") ? false : (stryCov_9fa48("80", "81"), (stryMutAct_9fa48("83") ? snap.scope === grant.scope : stryMutAct_9fa48("82") ? false : (stryCov_9fa48("82", "83"), snap.scope !== grant.scope)) || (stryMutAct_9fa48("85") ? snap.resourcePattern === grant.resourcePattern : stryMutAct_9fa48("84") ? false : (stryCov_9fa48("84", "85"), snap.resourcePattern !== grant.resourcePattern)))) || (stryMutAct_9fa48("87") ? snap.risk === grant.risk : stryMutAct_9fa48("86") ? false : (stryCov_9fa48("86", "87"), snap.risk !== grant.risk)))) || (stryMutAct_9fa48("89") ? snap.scope === request.scope : stryMutAct_9fa48("88") ? false : (stryCov_9fa48("88", "89"), snap.scope !== request.scope)))) || (stryMutAct_9fa48("91") ? snap.risk === request.risk : stryMutAct_9fa48("90") ? false : (stryCov_9fa48("90", "91"), snap.risk !== request.risk)))) {
          if (stryMutAct_9fa48("92")) {
            {}
          } else {
            stryCov_9fa48("92");
            return stryMutAct_9fa48("93") ? {} : (stryCov_9fa48("93"), {
              outcome: stryMutAct_9fa48("94") ? "" : (stryCov_9fa48("94"), "needs_approval"),
              code: stryMutAct_9fa48("95") ? "" : (stryCov_9fa48("95"), "frozen_grant_changed"),
              reasons: stryMutAct_9fa48("96") ? [] : (stryCov_9fa48("96"), [stryMutAct_9fa48("97") ? "" : (stryCov_9fa48("97"), "This grant was frozen at approval time and its terms have changed. Fresh approval is required.")]),
              matchedGrantId: grant.id
            });
          }
        }
      }
    }
    if (stryMutAct_9fa48("101") ? (request.injectionFlagCount ?? 0) <= 0 : stryMutAct_9fa48("100") ? (request.injectionFlagCount ?? 0) >= 0 : stryMutAct_9fa48("99") ? false : stryMutAct_9fa48("98") ? true : (stryCov_9fa48("98", "99", "100", "101"), (stryMutAct_9fa48("102") ? request.injectionFlagCount && 0 : (stryCov_9fa48("102"), request.injectionFlagCount ?? 0)) > 0)) {
      if (stryMutAct_9fa48("103")) {
        {}
      } else {
        stryCov_9fa48("103");
        return stryMutAct_9fa48("104") ? {} : (stryCov_9fa48("104"), {
          outcome: stryMutAct_9fa48("105") ? "" : (stryCov_9fa48("105"), "needs_approval"),
          code: stryMutAct_9fa48("106") ? "" : (stryCov_9fa48("106"), "injection_flagged"),
          reasons: stryMutAct_9fa48("107") ? [] : (stryCov_9fa48("107"), [stryMutAct_9fa48("108") ? "" : (stryCov_9fa48("108"), "The action carries untrusted content flagged as a possible prompt injection. Review before it runs.")]),
          matchedGrantId: grant.id
        });
      }
    }
    if (stryMutAct_9fa48("111") ? request.alwaysRequiresApproval && request.risk === "high" : stryMutAct_9fa48("110") ? false : stryMutAct_9fa48("109") ? true : (stryCov_9fa48("109", "110", "111"), request.alwaysRequiresApproval || (stryMutAct_9fa48("113") ? request.risk !== "high" : stryMutAct_9fa48("112") ? false : (stryCov_9fa48("112", "113"), request.risk === (stryMutAct_9fa48("114") ? "" : (stryCov_9fa48("114"), "high")))))) {
      if (stryMutAct_9fa48("115")) {
        {}
      } else {
        stryCov_9fa48("115");
        return stryMutAct_9fa48("116") ? {} : (stryCov_9fa48("116"), {
          outcome: stryMutAct_9fa48("117") ? "" : (stryCov_9fa48("117"), "needs_approval"),
          code: stryMutAct_9fa48("118") ? "" : (stryCov_9fa48("118"), "always_requires_approval"),
          reasons: stryMutAct_9fa48("119") ? [] : (stryCov_9fa48("119"), [stryMutAct_9fa48("120") ? "" : (stryCov_9fa48("120"), "This action always requires your approval, even with a grant.")]),
          matchedGrantId: grant.id
        });
      }
    }
    if (stryMutAct_9fa48("123") ? request.spendCapMinor != null && request.costMinor != null || request.costMinor > request.spendCapMinor : stryMutAct_9fa48("122") ? false : stryMutAct_9fa48("121") ? true : (stryCov_9fa48("121", "122", "123"), (stryMutAct_9fa48("125") ? request.spendCapMinor != null || request.costMinor != null : stryMutAct_9fa48("124") ? true : (stryCov_9fa48("124", "125"), (stryMutAct_9fa48("127") ? request.spendCapMinor == null : stryMutAct_9fa48("126") ? true : (stryCov_9fa48("126", "127"), request.spendCapMinor != null)) && (stryMutAct_9fa48("129") ? request.costMinor == null : stryMutAct_9fa48("128") ? true : (stryCov_9fa48("128", "129"), request.costMinor != null)))) && (stryMutAct_9fa48("132") ? request.costMinor <= request.spendCapMinor : stryMutAct_9fa48("131") ? request.costMinor >= request.spendCapMinor : stryMutAct_9fa48("130") ? true : (stryCov_9fa48("130", "131", "132"), request.costMinor > request.spendCapMinor)))) {
      if (stryMutAct_9fa48("133")) {
        {}
      } else {
        stryCov_9fa48("133");
        return stryMutAct_9fa48("134") ? {} : (stryCov_9fa48("134"), {
          outcome: stryMutAct_9fa48("135") ? "" : (stryCov_9fa48("135"), "needs_approval"),
          code: stryMutAct_9fa48("136") ? "" : (stryCov_9fa48("136"), "spend_cap_exceeded"),
          reasons: stryMutAct_9fa48("137") ? [] : (stryCov_9fa48("137"), [stryMutAct_9fa48("138") ? `` : (stryCov_9fa48("138"), `Estimated cost ${request.costMinor} exceeds the spend cap ${request.spendCapMinor} (minor units).`)]),
          matchedGrantId: grant.id
        });
      }
    }
    if (stryMutAct_9fa48("141") ? ctx.approvalMode !== "ask_every_time" : stryMutAct_9fa48("140") ? false : stryMutAct_9fa48("139") ? true : (stryCov_9fa48("139", "140", "141"), ctx.approvalMode === (stryMutAct_9fa48("142") ? "" : (stryCov_9fa48("142"), "ask_every_time")))) {
      if (stryMutAct_9fa48("143")) {
        {}
      } else {
        stryCov_9fa48("143");
        return stryMutAct_9fa48("144") ? {} : (stryCov_9fa48("144"), {
          outcome: stryMutAct_9fa48("145") ? "" : (stryCov_9fa48("145"), "needs_approval"),
          code: stryMutAct_9fa48("146") ? "" : (stryCov_9fa48("146"), "approval_mode"),
          reasons: stryMutAct_9fa48("147") ? [] : (stryCov_9fa48("147"), [stryMutAct_9fa48("148") ? "" : (stryCov_9fa48("148"), "Workspace is set to ask before every action.")]),
          matchedGrantId: grant.id
        });
      }
    }
    if (stryMutAct_9fa48("151") ? ctx.approvalMode === "ask_risky" || request.risk !== "low" : stryMutAct_9fa48("150") ? false : stryMutAct_9fa48("149") ? true : (stryCov_9fa48("149", "150", "151"), (stryMutAct_9fa48("153") ? ctx.approvalMode !== "ask_risky" : stryMutAct_9fa48("152") ? true : (stryCov_9fa48("152", "153"), ctx.approvalMode === (stryMutAct_9fa48("154") ? "" : (stryCov_9fa48("154"), "ask_risky")))) && (stryMutAct_9fa48("156") ? request.risk === "low" : stryMutAct_9fa48("155") ? true : (stryCov_9fa48("155", "156"), request.risk !== (stryMutAct_9fa48("157") ? "" : (stryCov_9fa48("157"), "low")))))) {
      if (stryMutAct_9fa48("158")) {
        {}
      } else {
        stryCov_9fa48("158");
        return stryMutAct_9fa48("159") ? {} : (stryCov_9fa48("159"), {
          outcome: stryMutAct_9fa48("160") ? "" : (stryCov_9fa48("160"), "needs_approval"),
          code: stryMutAct_9fa48("161") ? "" : (stryCov_9fa48("161"), "approval_mode"),
          reasons: stryMutAct_9fa48("162") ? [] : (stryCov_9fa48("162"), [stryMutAct_9fa48("163") ? "" : (stryCov_9fa48("163"), "Workspace asks before risky actions, and this action is not low risk.")]),
          matchedGrantId: grant.id
        });
      }
    }
    return stryMutAct_9fa48("164") ? {} : (stryCov_9fa48("164"), {
      outcome: stryMutAct_9fa48("165") ? "" : (stryCov_9fa48("165"), "allow"),
      code: stryMutAct_9fa48("166") ? "" : (stryCov_9fa48("166"), "granted"),
      reasons: stryMutAct_9fa48("167") ? [] : (stryCov_9fa48("167"), [stryMutAct_9fa48("168") ? "" : (stryCov_9fa48("168"), "Covered by an active grant and workspace policy.")]),
      matchedGrantId: grant.id
    });
  }
}