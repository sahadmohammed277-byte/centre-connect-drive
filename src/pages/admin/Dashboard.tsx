import { useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { DataTableShell } from "@/components/admin/DataTableShell";
import { fetchSettings, calcSummary, AppSettings, DEFAULT_SETTINGS } from "@/lib/settings";
import { Users, UserX, MapPin, TrendingUp, IndianRupee, AlertTriangle, Stethoscope, Activity, HeartHandshake, CheckCircle2, XCircle, Percent } from "lucide-react";
import ReferralAnalytics from "@/components/admin/ReferralAnalytics";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";

interface Row {
  profile: any;
  checkin: any;
  centre: any;
  visitCount: number;
  doctorCount: number;
  cagCount: number;
  ptcaCount: number;
  revenue: number;
  referralCount: number;
}

const todayStr = () => new Date().toISOString().split("T")[0];

export default function AdminDashboardPage() {
  const [rows, setRows] = useState<Row[]>([]);
  const [centres, setCentres] = useState<any[]>([]);
  const [centreFilter, setCentreFilter] = useState("all");
  const [staffFilter, setStaffFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [topDoctors, setTopDoctors] = useState<{ name: string; count: number }[]>([]);
  const [fromDate, setFromDate] = useState<string>(todayStr());
  const [toDate, setToDate] = useState<string>(todayStr());
  const [datePreset, setDatePreset] = useState<"today" | "yesterday" | "last7" | "custom">("today");

  const applyPreset = (preset: typeof datePreset) => {
    setDatePreset(preset);
    const today = new Date();
    const iso = (d: Date) => d.toISOString().split("T")[0];
    switch (preset) {
      case "today":
        setFromDate(iso(today));
        setToDate(iso(today));
        break;
      case "yesterday": {
        const y = new Date(today);
        y.setDate(y.getDate() - 1);
        const s = iso(y);
        setFromDate(s);
        setToDate(s);
        break;
      }
      case "last7": {
        const start = new Date(today);
        start.setDate(start.getDate() - 6);
        setFromDate(iso(start));
        setToDate(iso(today));
        break;
      }
      default:
        break;
    }
  };

  useEffect(() => {
    void load();
    const ch = supabase
      .channel("admin-dashboard-procedures")
      .on("postgres_changes", { event: "*", schema: "public", table: "procedures" }, () => {
        void load();
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "referrals" }, () => {
        void load();
      })
      .subscribe();
    return () => { void supabase.removeChannel(ch); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fromDate, toDate, centreFilter, staffFilter]);

  async function load() {
    setLoading(true);
    const from = fromDate || todayStr();
    const to = toDate || fromDate || todayStr();
    const [centresRes, profilesRes, checkinsRes, visitsRes, procRes, s, rolesRes] = await Promise.all([
      supabase.from("centres").select("*").order("name"),
      supabase.from("profiles").select("*"),
      supabase.from("daily_checkins").select("*").gte("checkin_date", from).lte("checkin_date", to),
      supabase.from("visits").select("user_id, visitor_type, doctor_name, visitor_name, visit_date").gte("visit_date", from).lte("visit_date", to),
      supabase
        .from("procedures")
        .select("user_id, centre_id, procedure_type, procedure_status, estimated_value, procedure_date")
        .gte("procedure_date", from)
        .lte("procedure_date", to),
      fetchSettings(),
      supabase.from("user_roles").select("user_id, role"),
    ]);
    setSettings(s);

    // Only field staff count on the dashboard — admins' own check-ins/visits are excluded.
    const adminIds = new Set(
      ((rolesRes.data as any[]) || []).filter((r) => r.role === "admin").map((r) => r.user_id)
    );
    const staffProfiles = ((profilesRes.data as any[]) || []).filter((p) => !adminIds.has(p.user_id));
    setCentres(centresRes.data || []);

    const procsByUser = new Map<string, any[]>();
    ((procRes.data as any[]) || []).forEach((r) => {
      const arr = procsByUser.get(r.user_id) || [];
      arr.push(r);
      procsByUser.set(r.user_id, arr);
    });

    const built: Row[] = staffProfiles.map((p: any) => {
      const checkin = (checkinsRes.data || []).find((c: any) => c.user_id === p.user_id);
      const centre = (centresRes.data || []).find((c: any) => c.id === p.centre_id);
      const userVisits = (visitsRes.data || []).filter((v: any) => v.user_id === p.user_id);
      const userProcs = procsByUser.get(p.user_id) || [];
      const doneProcs = userProcs.filter((r) => r.procedure_status === "done");
      const cag = doneProcs.filter((r) => r.procedure_type === "cag").length;
      const ptca = doneProcs.filter((r) => r.procedure_type === "ptca").length;
      const revenue = doneProcs.reduce((a, r) => a + (Number(r.estimated_value) || 0), 0);
      return {
        profile: p,
        checkin,
        centre,
        visitCount: userVisits.length,
        doctorCount: userVisits.filter((v: any) => v.visitor_type === "doctor").length,
        cagCount: cag,
        ptcaCount: ptca,
        revenue,
        referralCount: userProcs.length,
      };
    });
    setRows(built);

    const docMap = new Map<string, number>();
    ((visitsRes.data as any[]) || [])
      .filter((v) => v.visitor_type === "doctor" && !adminIds.has(v.user_id))
      .forEach((v) => {
        const name = (v.doctor_name || v.visitor_name || "Unknown").trim();
        docMap.set(name, (docMap.get(name) || 0) + 1);
      });
    const top = Array.from(docMap.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);
    setTopDoctors(top);

    setLoading(false);
  }

  const filtered = rows
    .filter((r) => centreFilter === "all" || r.profile.centre_id === centreFilter)
    .filter((r) => staffFilter === "all" || r.profile.user_id === staffFilter)
    .filter((r) => {
      const q = search.toLowerCase();
      return (
        !q ||
        r.profile.full_name?.toLowerCase().includes(q) ||
        r.profile.employee_id?.toLowerCase().includes(q) ||
        r.centre?.name?.toLowerCase().includes(q)
      );
    });

  // Scope KPIs to centre + staff filters (date already applied at query level)
  const scoped = rows
    .filter((r) => centreFilter === "all" || r.profile.centre_id === centreFilter)
    .filter((r) => staffFilter === "all" || r.profile.user_id === staffFilter);

  const checkedIn = scoped.filter((r) => r.checkin).length;
  const notCheckedIn = scoped.length - checkedIn;
  const totalVisits = scoped.reduce((a, r) => a + r.visitCount, 0);
  const totalKm = scoped.reduce((a, r) => a + (r.checkin?.total_km ?? 0), 0);
  const totalCag = scoped.reduce((a, r) => a + r.cagCount, 0);
  const totalPtca = scoped.reduce((a, r) => a + r.ptcaCount, 0);
  const totalRevenue = scoped.reduce((a, r) => a + r.revenue, 0);
  const totalAllowance = scoped.reduce((a, r) => {
    const sum = calcSummary(r.checkin?.total_km ?? 0, r.visitCount, settings);
    return a + sum.total;
  }, 0);

  // Top performing staff by visit count today
  const topStaff = [...rows]
    .filter((r) => r.visitCount > 0 || r.revenue > 0)
    .sort((a, b) => b.visitCount - a.visitCount || b.revenue - a.revenue)
    .slice(0, 5);

  // Alerts: midday no-visits + low activity
  const now = new Date();
  const isAfterMidday = now.getHours() >= 12;
  const middayNoVisitAlerts = rows.filter((r) => r.checkin && r.visitCount === 0 && isAfterMidday);
  const lowActivityAlerts = rows.filter(
    (r) => r.checkin && r.visitCount > 0 && r.visitCount < 3
  );
  const daAlerts = rows.filter(
    (r) => r.checkin && r.visitCount > 0 && r.visitCount < settings.min_doctor_visits_for_da
  );
  const allAlerts = middayNoVisitAlerts.length + lowActivityAlerts.length + daAlerts.length;

  if (loading) {
    return (
      <div className="flex items-center justify-center py-20">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
      </div>
    );
  }

  const datePresets = [
    { value: "today" as const, label: "Today" },
    { value: "yesterday" as const, label: "Yesterday" },
    { value: "last7" as const, label: "Last 7 Days" },
    { value: "custom" as const, label: "Custom" },
  ];

  const overviewTitle = (() => {
    if (fromDate === toDate) {
      const d = new Date(fromDate);
      if (fromDate === todayStr()) return "Today's Overview";
      const y = new Date();
      y.setDate(y.getDate() - 1);
      if (fromDate === y.toISOString().split("T")[0]) return "Yesterday's Overview";
      return d.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
    }
    return "Overview";
  })();

  return (
    <div className="space-y-8">
      {/* Page heading */}
      <div className="flex items-end justify-between flex-wrap gap-3">
        <div>
          <h2 className="text-xl font-semibold tracking-tight">{overviewTitle}</h2>
          <p className="text-sm text-muted-foreground">
            {fromDate === toDate
              ? new Date(fromDate).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" })
              : `${fromDate} → ${toDate}`}
          </p>
        </div>
        <Badge variant="outline" className="gap-1.5 font-normal">
          <span className="h-1.5 w-1.5 rounded-full bg-success" /> Live
        </Badge>
      </div>

      {/* Filters: quick presets + date range + centre + staff */}
      <div className="flex flex-col gap-4 rounded-lg border bg-card p-4">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium text-muted-foreground">Date range:</span>
          {datePresets.map(({ value, label }) => (
            <Button
              key={value}
              variant={datePreset === value ? "default" : "outline"}
              size="sm"
              className="h-8 text-xs"
              onClick={() => applyPreset(value)}
            >
              {label}
            </Button>
          ))}
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1">
            <Label className="text-xs text-muted-foreground">From</Label>
            <Input
              type="date"
              value={fromDate}
              onChange={(e) => {
                setFromDate(e.target.value);
                setDatePreset("custom");
              }}
              className="h-9 w-[160px]"
            />
          </div>
          <div className="space-y-1">
            <Label className="text-xs text-muted-foreground">To</Label>
            <Input
              type="date"
              value={toDate}
              onChange={(e) => {
                setToDate(e.target.value);
                setDatePreset("custom");
              }}
              className="h-9 w-[160px]"
            />
          </div>
          <div className="space-y-1">
            <Label className="text-xs text-muted-foreground">Centre</Label>
            <Select value={centreFilter} onValueChange={setCentreFilter}>
              <SelectTrigger className="h-9 w-[180px]"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Centres</SelectItem>
                {centres.map((c) => (
                  <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label className="text-xs text-muted-foreground">Staff</Label>
            <Select value={staffFilter} onValueChange={setStaffFilter}>
              <SelectTrigger className="h-9 w-[200px]"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Staff</SelectItem>
                {rows.map((r) => (
                  <SelectItem key={r.profile.user_id} value={r.profile.user_id}>{r.profile.full_name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button
            variant="outline"
            size="sm"
            className="h-9"
            onClick={() => {
              applyPreset("today");
              setCentreFilter("all");
              setStaffFilter("all");
            }}
          >
            Reset
          </Button>
        </div>
      </div>

      {/* Activity section */}
      <Section title="Activity" subtitle="Real-time field & travel metrics">
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <StatCard icon={Users} label="Checked In" value={`${checkedIn} / ${rows.length}`} tone="success" />
          <StatCard icon={UserX} label="Not Checked In" value={notCheckedIn} tone="destructive" />
          <StatCard icon={Activity} label="Visits Today" value={totalVisits} tone="primary" />
          <StatCard icon={MapPin} label="KM Today" value={totalKm.toFixed(1)} tone="neutral" />
        </div>
      </Section>

      {/* Business section */}
      <Section title="Business" subtitle="Procedures & revenue generated today">
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <StatCard icon={Stethoscope} label="CAG Today" value={totalCag} tone="primary" />
          <StatCard icon={TrendingUp} label="PTCA Today" value={totalPtca} tone="primary" />
          <StatCard icon={IndianRupee} label="Revenue Today" value={`₹${totalRevenue.toFixed(0)}`} tone="success" />
          <StatCard icon={IndianRupee} label="TA + DA Today" value={`₹${totalAllowance.toFixed(0)}`} tone="neutral" />
        </div>
      </Section>

      {/* Referral analytics */}
      <Section title="Referrals" subtitle="All-time procedure tracking & conversion">
        <ReferralAnalytics fromDate={fromDate} toDate={toDate} centreId={centreFilter === "all" ? undefined : centreFilter} userId={staffFilter === "all" ? undefined : staffFilter} />
      </Section>

      {/* Top performers */}
      <Section title="Top Performers">
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <Card className="shadow-card border-border/60">
            <CardHeader className="pb-3">
              <CardTitle className="text-sm font-semibold flex items-center gap-2 text-foreground/80">
                <TrendingUp className="h-4 w-4 text-primary" /> Top Performing Staff
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-1.5">
              {topStaff.length === 0 ? (
                <p className="text-sm text-muted-foreground py-6 text-center">No activity yet today.</p>
              ) : (
                topStaff.map((r, i) => (
                  <div key={r.profile.id} className="flex items-center justify-between rounded-md px-2 py-2 hover:bg-muted/50 transition-colors">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="flex h-7 w-7 items-center justify-center rounded-full bg-primary/10 text-primary text-xs font-semibold">
                        {i + 1}
                      </div>
                      <div className="min-w-0">
                        <p className="text-sm font-medium truncate">{r.profile.full_name}</p>
                        <p className="text-xs text-muted-foreground truncate">{r.centre?.name || "—"}</p>
                      </div>
                    </div>
                    <div className="text-right text-xs">
                      <p className="font-semibold">{r.visitCount} visits</p>
                      <p className="text-muted-foreground">₹{r.revenue.toFixed(0)}</p>
                    </div>
                  </div>
                ))
              )}
            </CardContent>
          </Card>

          <Card className="shadow-card border-border/60">
            <CardHeader className="pb-3">
              <CardTitle className="text-sm font-semibold flex items-center gap-2 text-foreground/80">
                <Stethoscope className="h-4 w-4 text-primary" /> Top Doctors
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-1.5">
              {topDoctors.length === 0 ? (
                <p className="text-sm text-muted-foreground py-6 text-center">No doctor visits yet today.</p>
              ) : (
                topDoctors.map((d, i) => (
                  <div key={d.name} className="flex items-center justify-between rounded-md px-2 py-2 hover:bg-muted/50 transition-colors">
                    <div className="flex items-center gap-3">
                      <div className="flex h-7 w-7 items-center justify-center rounded-full bg-accent/10 text-accent text-xs font-semibold">
                        {i + 1}
                      </div>
                      <p className="text-sm font-medium">{d.name}</p>
                    </div>
                    <PillBadge tone="neutral">{d.count} visits</PillBadge>
                  </div>
                ))
              )}
            </CardContent>
          </Card>
        </div>
      </Section>

      {/* Tables */}
      <Section title="Staff Activity">
        <Tabs defaultValue="live" className="space-y-4">
          <TabsList>
            <TabsTrigger value="live">Live Status</TabsTrigger>
            <TabsTrigger value="daily">Daily Summary</TabsTrigger>
            <TabsTrigger value="alerts">
              Alerts {allAlerts > 0 && <Badge variant="destructive" className="ml-2 h-5 px-1.5 text-[10px]">{allAlerts}</Badge>}
            </TabsTrigger>
          </TabsList>

          <TabsContent value="live">
            <DataTableShell
              searchValue={search}
              onSearchChange={setSearch}
              searchPlaceholder="Search staff…"
              isEmpty={filtered.length === 0}
              filters={
                <Select value={centreFilter} onValueChange={setCentreFilter}>
                  <SelectTrigger className="w-[200px]"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All Centres</SelectItem>
                    {centres.map((c) => (
                      <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              }
            >
              <Table>
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead className="h-10 text-xs font-medium uppercase tracking-wide text-muted-foreground">Staff</TableHead>
                    <TableHead className="h-10 text-xs font-medium uppercase tracking-wide text-muted-foreground">Centre</TableHead>
                    <TableHead className="h-10 text-xs font-medium uppercase tracking-wide text-muted-foreground">Status</TableHead>
                    <TableHead className="h-10 text-xs font-medium uppercase tracking-wide text-muted-foreground">Check-in</TableHead>
                    <TableHead className="h-10 text-xs font-medium uppercase tracking-wide text-muted-foreground text-right">Visits</TableHead>
                    <TableHead className="h-10 text-xs font-medium uppercase tracking-wide text-muted-foreground text-right">Doctors</TableHead>
                    <TableHead className="h-10 text-xs font-medium uppercase tracking-wide text-muted-foreground text-right">CAG</TableHead>
                    <TableHead className="h-10 text-xs font-medium uppercase tracking-wide text-muted-foreground text-right">PTCA</TableHead>
                    <TableHead className="h-10 text-xs font-medium uppercase tracking-wide text-muted-foreground text-right">Revenue</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filtered.map((r, idx) => (
                    <TableRow
                      key={r.profile.id}
                      className={`h-11 transition-colors ${idx % 2 === 1 ? "bg-muted/30" : ""} hover:bg-primary/5`}
                    >
                      <TableCell className="py-2 font-medium">{r.profile.full_name}</TableCell>
                      <TableCell className="py-2 text-muted-foreground">{r.centre?.name || "—"}</TableCell>
                      <TableCell className="py-2">
                        {r.checkin ? (
                          <PillBadge tone="success">Checked-in</PillBadge>
                        ) : (
                          <PillBadge tone="destructive">Not checked-in</PillBadge>
                        )}
                      </TableCell>
                      <TableCell className="py-2 text-xs text-muted-foreground tabular-nums">
                        {r.checkin?.checkin_time
                          ? new Date(r.checkin.checkin_time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
                          : "—"}
                      </TableCell>
                      <TableCell className="py-2 text-right tabular-nums">{r.visitCount}</TableCell>
                      <TableCell className="py-2 text-right tabular-nums">{r.doctorCount}</TableCell>
                      <TableCell className="py-2 text-right tabular-nums">{r.cagCount}</TableCell>
                      <TableCell className="py-2 text-right tabular-nums">{r.ptcaCount}</TableCell>
                      <TableCell className="py-2 text-right tabular-nums font-medium">₹{r.revenue.toFixed(0)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </DataTableShell>
          </TabsContent>

          <TabsContent value="daily">
            <DataTableShell
              searchValue={search}
              onSearchChange={setSearch}
              isEmpty={filtered.length === 0}
            >
              <Table>
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead className="h-10 text-xs font-medium uppercase tracking-wide text-muted-foreground">Staff</TableHead>
                    <TableHead className="h-10 text-xs font-medium uppercase tracking-wide text-muted-foreground">Centre</TableHead>
                    <TableHead className="h-10 text-xs font-medium uppercase tracking-wide text-muted-foreground text-right">KM</TableHead>
                    <TableHead className="h-10 text-xs font-medium uppercase tracking-wide text-muted-foreground text-right">Doctors</TableHead>
                    <TableHead className="h-10 text-xs font-medium uppercase tracking-wide text-muted-foreground text-right">Referrals</TableHead>
                    <TableHead className="h-10 text-xs font-medium uppercase tracking-wide text-muted-foreground text-right">Revenue</TableHead>
                    <TableHead className="h-10 text-xs font-medium uppercase tracking-wide text-muted-foreground text-right">TA</TableHead>
                    <TableHead className="h-10 text-xs font-medium uppercase tracking-wide text-muted-foreground text-right">DA</TableHead>
                    <TableHead className="h-10 text-xs font-medium uppercase tracking-wide text-muted-foreground text-right">Total</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filtered.map((r, idx) => {
                    const sum = calcSummary(r.checkin?.total_km ?? 0, r.doctorCount, settings);
                    return (
                      <TableRow
                        key={r.profile.id}
                        className={`h-11 transition-colors ${idx % 2 === 1 ? "bg-muted/30" : ""} hover:bg-primary/5`}
                      >
                        <TableCell className="py-2 font-medium">{r.profile.full_name}</TableCell>
                        <TableCell className="py-2 text-muted-foreground">{r.centre?.name || "—"}</TableCell>
                        <TableCell className="py-2 text-right tabular-nums">{sum.totalKm.toFixed(1)}</TableCell>
                        <TableCell className="py-2 text-right tabular-nums">{sum.doctorCount}</TableCell>
                        <TableCell className="py-2 text-right tabular-nums">{r.referralCount}</TableCell>
                        <TableCell className="py-2 text-right tabular-nums">₹{r.revenue.toFixed(0)}</TableCell>
                        <TableCell className="py-2 text-right tabular-nums">₹{sum.ta.toFixed(0)}</TableCell>
                        <TableCell className="py-2 text-right tabular-nums">₹{sum.da.toFixed(0)}</TableCell>
                        <TableCell className="py-2 text-right tabular-nums font-semibold">₹{sum.total.toFixed(0)}</TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </DataTableShell>
          </TabsContent>

          <TabsContent value="alerts">
            <Card className="shadow-card border-border/60">
              <CardContent className="p-4 space-y-2">
                {allAlerts === 0 ? (
                  <p className="text-sm text-muted-foreground py-10 text-center">All clear — no alerts.</p>
                ) : (
                  <>
                    {middayNoVisitAlerts.map((r) => (
                      <AlertRow
                        key={`mid-${r.profile.id}`}
                        tone="destructive"
                        icon={<AlertTriangle className="h-4 w-4 text-destructive shrink-0" />}
                        title={r.profile.full_name}
                        message="No visits recorded yet — past midday."
                        centre={r.centre?.name}
                      />
                    ))}
                    {lowActivityAlerts.map((r) => (
                      <AlertRow
                        key={`low-${r.profile.id}`}
                        tone="warning"
                        icon={<Activity className="h-4 w-4 text-warning shrink-0" />}
                        title={r.profile.full_name}
                        message={`Low activity — only ${r.visitCount} visit(s) so far.`}
                        centre={r.centre?.name}
                      />
                    ))}
                    {daAlerts.map((r) => (
                      <AlertRow
                        key={`da-${r.profile.id}`}
                        tone="warning"
                        icon={<HeartHandshake className="h-4 w-4 text-warning shrink-0" />}
                        title={r.profile.full_name}
                        message={`Only ${r.visitCount} visit(s) — needs ${settings.min_doctor_visits_for_da} for DA eligibility.`}
                        centre={r.centre?.name}
                      />
                    ))}
                  </>
                )}
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      </Section>
    </div>
  );
}

function Section({ title, subtitle, children }: { title: string; subtitle?: string; children: React.ReactNode }) {
  return (
    <section className="space-y-3">
      <div>
        <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{title}</h3>
        {subtitle && <p className="text-xs text-muted-foreground/80 mt-0.5">{subtitle}</p>}
      </div>
      {children}
    </section>
  );
}

function PillBadge({ tone, children }: { tone: "success" | "destructive" | "warning" | "neutral"; children: React.ReactNode }) {
  const map = {
    success: "bg-success/10 text-success ring-success/20",
    destructive: "bg-destructive/10 text-destructive ring-destructive/20",
    warning: "bg-warning/10 text-warning ring-warning/20",
    neutral: "bg-muted text-foreground/70 ring-border",
  } as const;
  return (
    <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${map[tone]}`}>
      {children}
    </span>
  );
}

function AlertRow({ tone, icon, title, message, centre }: { tone: "destructive" | "warning"; icon: React.ReactNode; title: string; message: string; centre?: string }) {
  const cls = tone === "destructive" ? "border-destructive/20 bg-destructive/5" : "border-warning/20 bg-warning/5";
  return (
    <div className={`flex items-center gap-3 rounded-lg border ${cls} p-3`}>
      {icon}
      <div className="flex-1 min-w-0">
        <p className="text-sm font-medium truncate">{title}</p>
        <p className="text-xs text-muted-foreground truncate">{message}</p>
      </div>
      {centre && <PillBadge tone="neutral">{centre}</PillBadge>}
    </div>
  );
}

function StatCard({ icon: Icon, label, value, tone }: { icon: any; label: string; value: any; tone: "primary" | "success" | "destructive" | "warning" | "neutral" }) {
  const toneMap: Record<string, string> = {
    primary: "bg-primary/10 text-primary",
    success: "bg-success/10 text-success",
    destructive: "bg-destructive/10 text-destructive",
    warning: "bg-warning/10 text-warning",
    neutral: "bg-muted text-foreground/70",
  };
  return (
    <Card className="shadow-card border-border/60 hover:shadow-card-hover transition-shadow h-28">
      <CardContent className="p-4 h-full flex flex-col justify-center">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-xs font-medium text-muted-foreground">{label}</p>
            <p className="text-2xl font-bold tracking-tight mt-1 truncate">{value}</p>
          </div>
          <div className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${toneMap[tone]}`}>
            <Icon className="h-4 w-4" strokeWidth={2} />
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

