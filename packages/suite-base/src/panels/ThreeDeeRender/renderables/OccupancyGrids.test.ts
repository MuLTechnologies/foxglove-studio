import {
  IRenderer,
  RendererSubscription,
} from "@lichtblick/suite-base/panels/ThreeDeeRender/IRenderer";
import { SharedGeometry } from "@lichtblick/suite-base/panels/ThreeDeeRender/SharedGeometry";

import { OccupancyGrids } from "./OccupancyGrids";

const GRID_TOPIC = "/costmap";
const UPDATES_TOPIC = "/costmap_updates";
const WIDTH = 4;
const HEIGHT = 3;

function makeRenderer(topicsConfig: Record<string, { visible?: boolean }> = {}) {
  const errors = {
    add: jest.fn(),
    addToTopic: jest.fn(),
    remove: jest.fn(),
    removeFromTopic: jest.fn(),
    clearPath: jest.fn(),
  };
  const renderer = {
    config: { topics: topicsConfig },
    settings: { errors, setNodesForKey: jest.fn() },
    sharedGeometry: new SharedGeometry(),
    normalizeFrameId: jest.fn((id: string) => id),
    queueAnimationFrame: jest.fn(),
    topics: [],
  } as unknown as IRenderer;
  return { renderer, errors };
}

function gridEvent(data: number[], sec: number) {
  return {
    topic: GRID_TOPIC,
    schemaName: "nav_msgs/msg/OccupancyGrid",
    receiveTime: { sec, nsec: 0 },
    sizeInBytes: 0,
    message: {
      header: { frame_id: "map", stamp: { sec, nsec: 0 } },
      info: {
        map_load_time: { sec: 0, nsec: 0 },
        resolution: 0.05,
        width: WIDTH,
        height: HEIGHT,
        origin: { position: { x: 0, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } },
      },
      data: new Int8Array(data),
    },
  };
}

function updateEvent(
  area: { x: number; y: number; width: number; height: number },
  data: number[],
  sec: number,
) {
  return {
    topic: UPDATES_TOPIC,
    schemaName: "map_msgs/msg/OccupancyGridUpdate",
    receiveTime: { sec, nsec: 0 },
    sizeInBytes: 0,
    message: { header: { frame_id: "map", stamp: { sec: 0, nsec: 0 } }, ...area, data },
  };
}

function setup(topicsConfig?: Record<string, { visible?: boolean }>) {
  const { renderer, errors } = makeRenderer(topicsConfig);
  const extension = new OccupancyGrids(renderer);
  const [gridSub, updateSub] = extension
    .getSubscriptions()
    .map((s) => s.subscription as RendererSubscription);
  const handleGrid = (event: ReturnType<typeof gridEvent>) => {
    gridSub!.handler(event as never);
  };
  const handleUpdate = (event: ReturnType<typeof updateEvent>) => {
    updateSub!.handler(event as never);
  };
  return { extension, errors, handleGrid, handleUpdate, updateSub: updateSub! };
}

const zeros = () => new Array<number>(WIDTH * HEIGHT).fill(0);

// Default custom colors: 0 is white, 100 is black
function texelRed(extension: OccupancyGrids, index: number): number {
  const rgba = extension.renderables.get(GRID_TOPIC)!.userData.texture.image.data;
  return rgba[index * 4]!;
}

describe("OccupancyGrids updates", () => {
  it("applies an update to the grid data and texture", () => {
    const { extension, handleGrid, handleUpdate } = setup();
    const received = new Int8Array(zeros());
    const event = gridEvent([], 1);
    event.message.data = received;
    handleGrid(event);

    handleUpdate(updateEvent({ x: 1, y: 1, width: 2, height: 2 }, [100, 50, 100, 100], 2));

    const data = Array.from(extension.renderables.get(GRID_TOPIC)!.userData.occupancyGrid.data);
    // prettier-ignore
    expect(data).toEqual([
      0, 0, 0, 0,
      0, 100, 50, 0,
      0, 100, 100, 0,
    ]);
    expect(texelRed(extension, 5)).toBe(0);
    expect(texelRed(extension, 0)).toBe(255);
    expect(texelRed(extension, 6)).toBeGreaterThan(0);
    expect(texelRed(extension, 6)).toBeLessThan(255);
    // The received message buffer is not modified
    expect(Array.from(received)).toEqual(zeros());
  });

  it("ignores an update before any grid", () => {
    const { extension, errors, handleUpdate } = setup();
    handleUpdate(updateEvent({ x: 0, y: 0, width: 1, height: 1 }, [100], 1));
    expect(extension.renderables.size).toBe(0);
    expect(errors.addToTopic).not.toHaveBeenCalled();
  });

  it("ignores an update older than the current grid", () => {
    const { extension, handleGrid, handleUpdate } = setup();
    handleGrid(gridEvent(zeros(), 5));
    handleUpdate(updateEvent({ x: 0, y: 0, width: 1, height: 1 }, [100], 4));
    expect(Array.from(extension.renderables.get(GRID_TOPIC)!.userData.occupancyGrid.data)).toEqual(
      zeros(),
    );
  });

  it.each([
    ["outside the grid", { x: 3, y: 0, width: 2, height: 1 }, [100, 100]],
    ["with the wrong data length", { x: 0, y: 0, width: 2, height: 1 }, [100]],
  ])("reports an update %s and leaves the grid unchanged", (_name, area, data) => {
    const { extension, errors, handleGrid, handleUpdate } = setup();
    handleGrid(gridEvent(zeros(), 1));
    handleUpdate(updateEvent(area, data, 2));
    expect(errors.addToTopic).toHaveBeenCalledWith(
      GRID_TOPIC,
      "INVALID_OCCUPANCY_GRID_UPDATE",
      expect.any(String),
    );
    expect(Array.from(extension.renderables.get(GRID_TOPIC)!.userData.occupancyGrid.data)).toEqual(
      zeros(),
    );
  });

  it("replaces updated data with a new full grid", () => {
    const { extension, handleGrid, handleUpdate } = setup();
    handleGrid(gridEvent(zeros(), 1));
    handleUpdate(updateEvent({ x: 0, y: 0, width: 1, height: 1 }, [100], 2));
    const fresh = new Array<number>(WIDTH * HEIGHT).fill(50);
    handleGrid(gridEvent(fresh, 3));
    handleUpdate(updateEvent({ x: 3, y: 2, width: 1, height: 1 }, [100], 4));

    const expected = [...fresh];
    expected[WIDTH * HEIGHT - 1] = 100;
    expect(Array.from(extension.renderables.get(GRID_TOPIC)!.userData.occupancyGrid.data)).toEqual(
      expected,
    );
    expect(texelRed(extension, 0)).toBe(texelRed(extension, 1));
  });

  it("subscribes to updates only while the matching grid is visible", () => {
    const { updateSub } = setup({ [GRID_TOPIC]: { visible: true }, "/other": { visible: false } });
    expect(updateSub.shouldSubscribe!(UPDATES_TOPIC)).toBe(true);
    expect(updateSub.shouldSubscribe!("/other_updates")).toBe(false);
    expect(updateSub.shouldSubscribe!("/missing_updates")).toBe(false);
    expect(updateSub.shouldSubscribe!("/costmap_update")).toBe(false);
  });
});
