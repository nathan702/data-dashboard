import { useEffect, useRef } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { POOLESVILLE } from "@dash/shared";

/**
 * A small map of one household's home (rounded to about 100 m by the build)
 * and Poolesville. Only OpenStreetMap tiles are requested: the browser asks
 * for map squares around the point, never sending a name or an address.
 */
export default function HouseholdMap({ location }: { location: { lat: number; lon: number } }) {
  const el = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!el.current) return;
    const m = L.map(el.current, { scrollWheelZoom: false, attributionControl: true, zoomControl: true });
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 15,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      className: "map-tiles",
    }).addTo(m);
    const accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#2a78d6";
    const home: L.LatLngTuple = [location.lat, location.lon];
    const camp: L.LatLngTuple = [POOLESVILLE.lat, POOLESVILLE.lon];
    L.circleMarker(home, { radius: 7, color: "#fff", weight: 2, fillColor: accent, fillOpacity: 1 }).bindTooltip("Home (about 100 m)").addTo(m);
    L.circleMarker(camp, { radius: 5, color: accent, weight: 2, fillColor: "#fff", fillOpacity: 1 }).bindTooltip("Poolesville").addTo(m);
    m.fitBounds(L.latLngBounds([home, camp]).pad(0.3), { maxZoom: 13 });
    return () => {
      m.remove();
    };
  }, [location.lat, location.lon]);
  return <div ref={el} className="household-map" aria-label="Map of the home's area and Poolesville" />;
}
