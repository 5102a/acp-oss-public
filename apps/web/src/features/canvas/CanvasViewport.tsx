import { canvasNodeSize } from "@acp/sdk/canvas-layout";
import { canvasEdgePath, readCanvasRouting } from "@acp/sdk/canvas-routing";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { BaseEdge, useNodes, MiniMap, type EdgeProps, type Node } from "@xyflow/react";
import { miniMapViewportFrame, type MiniMapFrame } from "./viewport-geometry.ts";

function MiniMapViewportOutline(): JSX.Element | null {
  const [target, setTarget] = useState<HTMLElement | null>(null);
  const [frame, setFrame] = useState<MiniMapFrame | null>(null);
  useEffect(() => {
    const minimap = document.querySelector<HTMLElement>(".canvas-region .react-flow__minimap");
    if (!minimap) return;
    setTarget(minimap);
    const read = () => {
      const svg = minimap.querySelector<SVGSVGElement>(".react-flow__minimap-svg");
      const path = svg?.querySelector<SVGPathElement>(".react-flow__minimap-mask");
      const next = svg ? miniMapViewportFrame(svg.getAttribute("viewBox") || "", path?.getAttribute("d") || "") : null;
      setFrame((current) => current && next && Object.keys(next).every((key) => current[key as keyof MiniMapFrame] === next[key as keyof MiniMapFrame]) ? current : next);
    };
    read();
    const observer = new MutationObserver(read);
    observer.observe(minimap, { subtree: true, childList: true, attributes: true, attributeFilter: ["d", "viewBox"] });
    return () => { observer.disconnect(); setTarget(null); };
  }, []);
  return target && frame ? createPortal(<svg className="acp-minimap-viewport-outline" viewBox={frame.viewBox} aria-hidden="true"><rect x={frame.x} y={frame.y} width={frame.width} height={frame.height} vectorEffect="non-scaling-stroke" /></svg>, target) : null;
}

const routingScenes = new WeakMap<Node[], { obstacles: ReturnType<typeof routingObstacles>; paths: Map<string, string> }>();
function routingObstacles(nodes: Node[]) { return nodes.map(n => ({ id: n.id, x: n.position.x, y: n.position.y, ...canvasNodeSize(n) })); }
function RoutedCanvasEdge(props: EdgeProps): JSX.Element {
  const nodes = useNodes();
  let scene = routingScenes.get(nodes);
  if (!scene) { scene = { obstacles: routingObstacles(nodes), paths: new Map() }; routingScenes.set(nodes, scene); }
  const { sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition } = props;
  const preferences = readCanvasRouting(props.data);
  const key = [preferences.edge_style, preferences.avoid_nodes, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition].join(',');
  let path = scene.paths.get(key);
  if (path === undefined) {
    path = canvasEdgePath({ x: sourceX, y: sourceY }, { x: targetX, y: targetY }, scene.obstacles, preferences, sourcePosition, targetPosition);
    scene.paths.set(key, path);
  }
  return <BaseEdge id={props.id} path={path} markerEnd={props.markerEnd} style={props.style} interactionWidth={20} />;
}

export const CANVAS_EDGE_TYPES = { acpRoute: RoutedCanvasEdge };

export function CanvasMiniMap(): JSX.Element {
  return <><MiniMap ariaLabel="画布小地图，拖动视口框移动画布" pannable zoomable nodeStrokeWidth={0} maskStrokeWidth={0} position="bottom-left" /><MiniMapViewportOutline /></>;
}
