/* Demo yard. Status codes: P paid, W pending, D overdue, V available, R reserved. */
(function () {
  const ROWS = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"];
  const STATUS = { P: "paid", W: "pending", D: "overdue", V: "available", R: "reserved" };
  const TRUCKS = [
    "Kenworth T680",
    "Freightliner Cascadia",
    "Volvo VNL 860",
    "Peterbilt 579",
    "Mack Anthem",
    "International LT",
    "Kenworth W990",
    "Freightliner M2",
  ];
  const TRAILERS = [
    "53' dry van",
    "53' reefer",
    "48' flatbed",
    "53' dry van",
    "28' pup trailer",
    "tanker trailer",
    "53' reefer",
    "48' step deck",
  ];
  const TENANTS = [
    { name: "Redwood Freight", type: "truck", spots: 8 },
    { name: "Cascade Hauling", type: "truck", spots: 6 },
    { name: "Iron Mile Transport", type: "truck", spots: 7 },
    { name: "Harbor & Pine Carriers", type: "truck", spots: 5 },
    { name: "Summit Reefer Co.", type: "trailer", spots: 6 },
    { name: "Blackbird Trucking", type: "truck", spots: 5 },
    { name: "Lumen Cold Chain", type: "trailer", spots: 6 },
    { name: "Northspan Carriers", type: "truck", spots: 7 },
    { name: "Copper Ridge Transport", type: "truck", spots: 5 },
    { name: "Prairie Line Logistics", type: "trailer", spots: 6 },
    { name: "High Desert Haul", type: "truck", spots: 4 },
    { name: "Blue Ox Freight", type: "truck", spots: 6 },
    { name: "Marlowe Tanker", type: "trailer", spots: 4 },
    { name: "Kindling Transport", type: "truck", spots: 5 },
    { name: "Eastbound Provisions", type: "trailer", spots: 5 },
    { name: "Sable Road Lines", type: "truck", spots: 6 },
    { name: "Twin Cedar Carriers", type: "truck", spots: 5 },
    { name: "Orchard Flatbed Co.", type: "trailer", spots: 4 },
    { name: "Monument Logistics", type: "truck", spots: 6 },
    { name: "Clearwater Reefer", type: "trailer", spots: 5 },
    { name: "Bolt & Barrel Freight", type: "truck", spots: 4 },
    { name: "Range Goat Trucking", type: "truck", spots: 5 },
    { name: "Paper Mill Cartage", type: "trailer", spots: 6 },
    { name: "Golden Hour Transport", type: "truck", spots: 5 },
    { name: "Lowcountry Hauling", type: "truck", spots: 4 },
    { name: "Aster Fleet", type: "trailer", spots: 5 },
    { name: "Windrow Carriers", type: "truck", spots: 8 },
    { name: "Bricklane Logistics", type: "truck", spots: 40 },
  ];

  function pattern(parts) {
    const value = parts.map(([ch, n]) => ch.repeat(n)).join("");
    if (value.length !== 20) throw new Error("Row pattern must be 20 spots: " + value);
    return value;
  }

  const PATTERNS = [
    pattern([["P", 6], ["W", 2], ["P", 3], ["D", 1], ["P", 4], ["R", 2], ["P", 2]]),
    pattern([["P", 4], ["D", 1], ["P", 4], ["D", 1], ["W", 2], ["P", 3], ["D", 1], ["P", 3], ["V", 1]]),
    pattern([["P", 7], ["D", 1], ["W", 1], ["P", 5], ["D", 1], ["P", 3], ["V", 2]]),
    pattern([["P", 3], ["D", 1], ["W", 2], ["P", 6], ["D", 1], ["P", 3], ["D", 1], ["V", 3]]),
    pattern([["P", 10], ["D", 1], ["W", 1], ["P", 3], ["D", 2], ["V", 3]]),
    pattern([["V", 2], ["P", 9], ["D", 1], ["W", 1], ["P", 4], ["V", 3]]),
    pattern([["P", 6], ["D", 1], ["P", 5], ["D", 1], ["W", 2], ["P", 2], ["V", 3]]),
    pattern([["P", 8], ["D", 2], ["P", 5], ["V", 5]]),
    pattern([["R", 2], ["P", 5], ["D", 1], ["W", 2], ["P", 3], ["D", 2], ["V", 5]]),
    pattern([["V", 6], ["R", 2], ["P", 5], ["D", 1], ["P", 2], ["V", 4]]),
  ];

  function isoDate(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return y + "-" + m + "-" + day;
  }

  function hasHookup(row, slot) {
    if (row.length !== 1) return false;
    if ("ABC".includes(row)) return true;
    if ("DE".includes(row) && slot <= 10) return true;
    return false;
  }

  function listedType(row) {
    return row.length === 1 && "ABCDE".includes(row) ? "truck" : "trailer";
  }

  function monthlyRent(type, power, n) {
    const base = type === "trailer" ? 265 : 465;
    const hook = power ? (type === "trailer" ? 85 : 115) : 0;
    const wobble = ((n * 29) % 7) * 5 - 15;
    return base + hook + wobble;
  }

  function vehicleLabel(type, n) {
    if (type === "truck") {
      const year = 2017 + (n % 9);
      return year + " " + TRUCKS[n % TRUCKS.length] + " · Unit " + (120 + n);
    }
    if (type === "trailer") {
      return TRAILERS[n % TRAILERS.length] + " · TR-" + (1800 + n);
    }
    return "";
  }

  function buildSeed() {
    const spots = [];
    let lateCount = 0;
    ROWS.forEach((row, rowIndex) => {
      const layout = PATTERNS[rowIndex];
      for (let slot = 1; slot <= 20; slot++) {
        const status = STATUS[layout[slot - 1]];
        const n = rowIndex * 20 + slot;
        const power = hasHookup(row, slot);
        const late = status === "overdue" ? 1 + (lateCount++ % 3) : 0;
        spots.push({
          id: row + String(slot).padStart(2, "0"),
          row: row,
          slot: slot,
          customer: "",
          vehicleType: "",
          vehicle: "",
          rent: 0,
          power: power,
          startDate: "",
          dueDate: "",
          status: status,
          balance: 0,
          invoice: "",
          notes: status === "reserved" ? "Hold. Do not assign." : "",
          qbQueued: false,
          _late: late,
          _n: n,
        });
      }
    });

    const runs = [];
    ROWS.forEach((row) => {
      let run = [];
      const inRow = spots.filter((s) => s.row === row).sort((a, b) => a.slot - b.slot);
      inRow.forEach((spot) => {
        const leased = spot.status === "paid" || spot.status === "pending" || spot.status === "overdue";
        if (leased) run.push(spot);
        else if (run.length) {
          runs.push(run);
          run = [];
        }
      });
      if (run.length) runs.push(run);
    });

    let tenantIndex = 0;
    let left = TENANTS[0].spots;
    runs.forEach((run) => {
      let i = 0;
      while (i < run.length) {
        if (left <= 0) {
          tenantIndex = Math.min(tenantIndex + 1, TENANTS.length - 1);
          left = TENANTS[tenantIndex].spots;
        }
        const tenant = TENANTS[tenantIndex];
        const take = Math.min(left, run.length - i);
        for (let k = 0; k < take; k++) {
          const spot = run[i + k];
          spot.customer = tenant.name;
          spot.vehicleType = tenant.type;
          spot.vehicle = vehicleLabel(tenant.type, spot._n);
        }
        i += take;
        left -= take;
      }
    });

    const today = new Date();
    spots.forEach((spot, index) => {
      const leased = spot.status === "paid" || spot.status === "pending" || spot.status === "overdue";
      const type = spot.vehicleType || listedType(spot.row);
      spot.rent = monthlyRent(type, spot.power, spot._n);
      if (leased) {
        const started = new Date(today);
        started.setMonth(started.getMonth() - (4 + (spot._n % 20)));
        started.setDate(1 + (spot._n % 27));
        spot.startDate = isoDate(started);
        spot.invoice = "INV-" + (24000 + index);
      }
      if (spot.status === "paid") {
        spot.dueDate = isoDate(new Date(today.getFullYear(), today.getMonth() + 1, 1));
        spot.balance = 0;
      } else if (spot.status === "pending") {
        const due = new Date(today);
        due.setDate(due.getDate() + 7);
        spot.dueDate = isoDate(due);
        spot.balance = spot.rent;
      } else if (spot.status === "overdue") {
        const due = new Date(today.getFullYear(), today.getMonth(), 1);
        due.setMonth(due.getMonth() - spot._late);
        spot.dueDate = isoDate(due);
        spot.balance = spot.rent * spot._late;
      }
      delete spot._late;
      delete spot._n;
    });

    const open = spots.filter((s) => s.status === "pending" || s.status === "overdue");
    open.forEach((spot, i) => {
      spot.qbQueued = i % 2 === 0 && i < 10;
    });

    if (spots.length !== 200) throw new Error("Expected 200 spots");
    const ids = new Set(spots.map((s) => s.id));
    if (ids.size !== spots.length) throw new Error("Duplicate spot ids");
    return spots;
  }

  if (typeof window !== "undefined") window.buildSeed = buildSeed;
  if (typeof module !== "undefined" && module.exports) module.exports = { buildSeed: buildSeed };
})();
