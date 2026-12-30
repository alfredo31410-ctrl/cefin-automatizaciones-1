"use client";

import { useState } from "react";
import { AUTOMATION_TYPES } from "@/lib/domain/catalogs";
import type { Automation, AutomationType, Group } from "@/lib/domain/types";

function campaignOf(name: string) {
  const parts = name.split(" - ");
  if (!/^G\d+$/iu.test(parts.at(-2) ?? "")) return "";
  const prefix = parts.slice(0, -2);
  if (/^\d{4}-\d{2}-\d{2}$/u.test(prefix.at(-1) ?? "")) prefix.pop();
  return prefix.slice(0, -1).join(" - ").trim();
}

export function useGroupFilters(groups: Group[], automations: Automation[]) {
  const [search, setSearch] = useState("");
  const [campaign, setCampaign] = useState("");
  const [tag, setTag] = useState("");
  const campaigns = [...new Set(groups.map(({ name }) => campaignOf(name)).filter(Boolean))].sort();
  const tagged = new Set(tag ? automations.filter(({ type }) => type === tag).flatMap(({ groupIds }) => groupIds) : []);
  const filtered = groups.filter((group) => group.name.toLowerCase().includes(search.trim().toLowerCase()) &&
    (!campaign || campaignOf(group.name) === campaign) && (!tag || tagged.has(group.id)));
  return {
    filtered, controls: <div className="group-tools">
      <label>Buscar grupo <input value={search} onChange={(event) => setSearch(event.target.value)} /></label>
      <label>Campaña <select value={campaign} onChange={(event) => setCampaign(event.target.value)}>
        <option value="">Todas</option>{campaigns.map((item) => <option key={item}>{item}</option>)}
      </select></label>
      <label>Etiqueta de automatizaciones asociadas <select value={tag} onChange={(event) => setTag(event.target.value)}>
        <option value="">Todas</option>
        {(Object.keys(AUTOMATION_TYPES) as AutomationType[]).map((type) => <option key={type} value={type}>{AUTOMATION_TYPES[type].label}</option>)}
      </select></label>
    </div>,
  };
}
