// PlanUsage: the screen for get_my_plan. The plan name, a usage bar for the month, and what is included.
// There is NO checkout here and no card field (book lesson 20.15): paying happens on Stripe's own page, which the
// user reaches by asking the assistant to upgrade (upgrade_plan). Every value is drawn as React text only.
import { mount, Shell, useStockroom } from "../shared/stockroom-app";
import "../shared/dashboard.css";
import "./plan.css";

interface Plan {
  plan: { code: string; name: string; monthly_units: number; background_jobs: boolean; price_usd_per_month: number };
  usage: { month: string; used: number; remaining: number; percent_used: number };
  resets_on: string;
  can_upgrade: boolean;
  upgrade_to: string[];
}

const n = (v: number) => v.toLocaleString("en-US");

function PlanUsage() {
  const stockroom = useStockroom<Plan>("Stockroom plan and usage");
  return (
    <Shell title="Your plan" subtitle={stockroom.outcome?.data ? `${stockroom.outcome.data.plan.name} plan` : undefined} stockroom={stockroom}>
      {(d) => {
        const level = d.usage.percent_used >= 100 ? "full" : d.usage.percent_used >= 80 ? "high" : "ok";
        return (
          <div>
            <div className="kpis" role="list">
              <div className="kpi main" role="listitem"><span className="sub">Plan</span><strong>{d.plan.name}</strong></div>
              <div className="kpi" role="listitem"><span className="sub">Price</span><strong>{d.plan.price_usd_per_month === 0 ? "Free" : `$${d.plan.price_usd_per_month}/mo`}</strong></div>
              <div className="kpi" role="listitem"><span className="sub">Left this month</span><strong>{n(d.usage.remaining)}</strong></div>
            </div>
            <div className="meter" role="img" aria-label={`${d.usage.percent_used} percent of this month's allowance used`}>
              <span className={`meter-fill ${level}`} style={{ width: `${Math.max(1, d.usage.percent_used)}%` }} />
            </div>
            <p className="sub">
              {n(d.usage.used)} of {n(d.plan.monthly_units)} units used in {d.usage.month} ({d.usage.percent_used}%). Starts again on {d.resets_on}.
            </p>
            <p className="sub">Background jobs (bulk imports and sales reports): {d.plan.background_jobs ? "included" : "not included"}.</p>
            {d.can_upgrade ? (
              <p className="notice">To upgrade to {d.upgrade_to.join(" or ")}, ask the assistant to upgrade your plan. You pay on Stripe's own page, outside this chat.</p>
            ) : null}
          </div>
        );
      }}
    </Shell>
  );
}

mount(<PlanUsage />);
