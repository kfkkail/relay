// Existing 62 mm registrations predate storing the selected cut in the profile.
export function continuousRollLabel(media: string) {
  if (media === "roll_current_62x0mm") return "62 × 12.7 mm (continuous roll)";
  const size = /^relay_roll_(\d+(?:\.\d{1,2})?)x(\d+(?:\.\d{1,2})?)mm$/.exec(
    media,
  );
  return size ? `${size[1]} × ${size[2]} mm (continuous roll)` : null;
}
