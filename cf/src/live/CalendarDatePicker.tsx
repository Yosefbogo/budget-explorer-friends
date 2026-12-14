import React, { useEffect, useRef, useState } from "react";
import { todayISO } from "./format";
import { TAP, field } from "./ui";

// Compact, dependency-free calendar picker based on the EasyUI calendar interaction.
// ISO dates are handled as local calendar dates, avoiding UTC timezone shifts.
const parse = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(Number(s.slice(0,4)), Number(s.slice(5,7))-1, Number(s.slice(8,10))) : null;
const iso = (d: Date) => [d.getFullYear(), String(d.getMonth()+1).padStart(2,"0"), String(d.getDate()).padStart(2,"0")].join("-");
const pretty = (s: string) => { const d = parse(s); return d ? d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "Select date"; };
export default function CalendarDatePicker({ value, onChange, label }: { value: string; onChange: (date: string) => void; label: string }) {
  const [open, setOpen] = useState(false);
  const [month, setMonth] = useState(() => { const d = parse(value) || new Date(); return new Date(d.getFullYear(), d.getMonth(), 1); });
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => { if (open) { const d = parse(value) || parse(todayISO()) || new Date(); setMonth(new Date(d.getFullYear(), d.getMonth(), 1)); } }, [open]);
  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false); } };
    document.addEventListener("keydown", esc, true);
    return () => document.removeEventListener("keydown", esc, true);
  }, [open]);
  const offset = new Date(month.getFullYear(), month.getMonth(), 1).getDay();
  const count = new Date(month.getFullYear(), month.getMonth()+1, 0).getDate();
  const cells = Array.from({length: Math.ceil((offset+count)/7)*7}, (_,i) => i-offset+1);
  const move = (n: number) => setMonth(m => new Date(m.getFullYear(),m.getMonth()+n,1));
  return <div ref={root} style={{ position:"relative", flex:"1 1 auto", minWidth:130, fontSize:14, color:"var(--text2)" }}>
    <span style={{ display:"block", marginBottom:4 }}>{label}</span>
    <button type="button" aria-label={label + " date"} aria-expanded={open} onClick={() => setOpen(!open)} style={{ ...field, width:"100%", textAlign:"left", display:"flex", alignItems:"center", justifyContent:"space-between", gap:6, cursor:"pointer", color:"var(--text)", fontFamily:"inherit" }}>
      <span>{pretty(value)}</span><span aria-hidden="true" style={{ opacity:.65 }}>▦</span>
    </button>
    {open && <div onPointerDown={(e) => { if (e.target === e.currentTarget) setOpen(false); }} style={{ position:"fixed", inset:0, zIndex:200, background:"rgba(0,0,0,.35)", display:"flex", alignItems:"center", justifyContent:"center", padding:16 }}>
    <div role="dialog" aria-modal="true" aria-label={label + " calendar"} style={{ width:"min(340px, 100%)", boxSizing:"border-box", padding:12, border:"1px solid var(--hairline)", borderRadius:16, background:"var(--surface)", color:"var(--text)", boxShadow:"0 12px 36px rgba(0,0,0,.2)" }}>
      <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between", marginBottom:10 }}>
        <button type="button" aria-label="Previous month" onClick={() => move(-1)} style={nav}>‹</button>
        <strong style={{ fontSize:14 }}>{month.toLocaleDateString("en-US",{month:"long",year:"numeric"})}</strong>
        <button type="button" aria-label="Next month" onClick={() => move(1)} style={nav}>›</button>
      </div>
      <div style={{ display:"grid", gridTemplateColumns:"repeat(7,minmax(0,1fr))", gap:3, textAlign:"center" }}>
        {["S","M","T","W","T","F","S"].map((d,i)=><span key={i} style={{fontSize:11, padding:"6px 0",opacity:.6}}>{d}</span>)}
        {cells.map((day,i) => {
          const valid=day>0 && day<=count; const date=valid?iso(new Date(month.getFullYear(),month.getMonth(),day)):"";
          const selected=date===value; const today=date===todayISO();
          return valid ? <button type="button" key={i} aria-label={date} aria-pressed={selected} onClick={() => {onChange(date);setOpen(false);}} style={{border:today&&!selected?"1px solid var(--hairline)":"1px solid transparent",background:selected?"var(--text)":"transparent",color:selected?"var(--surface)":"var(--text)",borderRadius:999,width:"100%",aspectRatio:"1",fontSize:13,fontWeight:selected?700:400,cursor:"pointer",transition:"background .15s, color .15s"}}>{day}</button> : <span key={i}/>;
        })}
      </div>
      <div style={{display:"flex",justifyContent:"space-between",marginTop:10}}>
        <button type="button" onClick={() => {onChange("");setOpen(false);}} style={foot}>Clear</button>
        <button type="button" onClick={() => {onChange(todayISO());setOpen(false);}} style={foot}>Today</button>
      </div>
    </div></div>}
  </div>;
}
const nav: React.CSSProperties = { border:0, background:"transparent", color:"var(--text)", width:TAP, height:TAP, fontSize:24, cursor:"pointer", borderRadius:10 };
const foot: React.CSSProperties = { border:0, background:"transparent", color:"var(--accent)", minHeight:TAP, padding:"0 10px", cursor:"pointer", font:"600 14px var(--font)" };
