// Mission Control: one mod, four views chosen by props.view.
//   map    – the spatial view (map.js)
//   code   – the Code panel (code.js)
//   detail – mission and activity of the selected session (detail.js)
//   bar    – Espacio / Terminal / Git, selection summary, Code toggle (bar.js)
//   git    – Git and GitHub overview of every project (gitview.js, repos.js)
//   costs  – cost card per agent, grouped by project (costs.js)
// Data lives in adapter.js (sessions, projects) and git.js (files, changes);
// the one shared selection lives in selection.js.
import { View } from "gpui-kit";
import { props as hostProps } from "herdr";
import { MapView } from "./map.js";
import { CodeView } from "./code.js";
import { DetailView } from "./detail.js";
import { BarView } from "./bar.js";
import { GitView } from "./gitview.js";
import { CostsView } from "./costs.js";

const VIEWS = { map: MapView, code: CodeView, detail: DetailView, bar: BarView, git: GitView, costs: CostsView };

export default class MissionControl extends View {
  init(_props, cx) {
    // The layout block's props ({ view }) come from Herdr's props(), not init's argument.
    const props = hostProps() ?? {};
    const V = VIEWS[props.view] ?? MapView;
    this.impl = new V();
    this.impl.init(props, cx);
  }

  render(cx) {
    return this.impl.render(cx);
  }

  async close(cx) {
    this.impl.close?.(cx);
  }
}
