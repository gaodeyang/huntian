import React from 'react';
import { type NodeProps } from '@xyflow/react';

import type { RegionFlowNode } from './toFlowGraph';

/**
 * A cluster, drawn as an outline laid over the machines it holds.
 *
 * A cluster is not a container: two clusters may overlap, and a machine in two
 * clusters is one card with two memberships. So the cluster is a translucent
 * border around its machines rather than a box around them, and the fill is
 * faint enough that the machine underneath stays readable.
 *
 * The outline itself takes no clicks -- it sits over the machines -- so the
 * label tab is the one part the operator can press, and pressing it picks the
 * cluster as a release target.
 */
export function RegionNode({ data, selected }: NodeProps<RegionFlowNode>) {
  return (
    <div
      data-testid="fleet-topology-node"
      data-node-kind="region"
      data-cluster-id={data.clusterId}
      className={`h-full w-full rounded-xl border-2 ${
        selected ? 'ring-1 ring-blue-500/50' : ''
      }`}
      style={{
        borderColor: data.color,
        backgroundColor: `color-mix(in srgb, ${data.color} 7%, transparent)`,
      }}
    >
      <span
        data-testid="fleet-topology-region-label"
        className="pointer-events-auto absolute -top-[9px] left-2.5 inline-flex h-[18px] items-center gap-1 rounded-full border bg-card px-[7px] text-[10px] font-semibold"
        style={{ color: data.color, borderColor: data.color }}
      >
        {data.label}
      </span>
    </div>
  );
}

export default RegionNode;
