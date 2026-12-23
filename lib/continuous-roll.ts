export function continuousRollLabel(media: string) {
  if (media === "roll_current_62x0mm")
    return "62 mm continuous roll (PDF height, 50 mm default)";
  const size =
    /^relay_roll_(\d+)_(\d+(?:\.\d{1,2})?)x(\d+(?:\.\d{1,2})?)mm$/.exec(media);
  return size
    ? `${size[2]} mm roll (automatic length, ${size[3]}–${Number(size[1]) / 100} mm)`
    : null;
}
