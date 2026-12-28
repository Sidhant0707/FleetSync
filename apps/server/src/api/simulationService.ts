import {
  SimulationEngine,
} from "../domain/simulation.js";
import {
  expandRoute,
} from "../domain/routeExpansion.js";
import type {
  Order,
} from "../domain/types.js";
import {
  createDemoScenario,
  type DemoScenario,
} from "../demo/scenario.js";
import {
  toEventDto,
  toRouteDto,
  toStateDto,
  type EventsDto,
  type EventDto,
  type RouteDto,
  type ScenarioDto,
  type SimulationStateDto,
} from "./dto.js";

import { ApiError } from "./apiError.js";
import type { DemoNetwork } from "../../../../packages/network.js";
import { createGreaterNoidaScenario } from "../demo/greaterNoida.js";
import { createDispatchScenario } from "../demo/dispatchScenario.js";
import { OperationalEventOrchestrator, PRODUCT_POLICIES } from "../domain/eventOrchestrator.js";
import { readCommand } from "./dispatchCommand.js";
import { assignmentText, decisionText, operatorEvent } from "./dispatchReport.js";
import { dispatchState } from "./dispatchState.js";

export { ApiError };

export class SimulationService {
  #scenario: DemoScenario;
  #network: DemoNetwork | undefined;
  #engine: SimulationEngine;
  #orchestrator: OperationalEventOrchestrator | undefined;
  #initialScenario: ScenarioDto;
  #timeline: EventDto[] = [];
  #engineCursor = 0;
  #commandNumber = 0;
  #customIds = new Set<string>();

  static dashboard(): SimulationService {
    return new SimulationService(createDispatchScenario, { dispatch: true, networks: true });
  }

  static live(createScenario = createDispatchScenario): SimulationService {
    return new SimulationService(createScenario, { dispatch: true });
  }

  constructor(
    private readonly createScenario:
      () => DemoScenario =
      createDemoScenario,
    private readonly options: { readonly dispatch?: boolean; readonly networks?: boolean } = {},
  ) {
    this.#network = options.networks ? "synthetic" : undefined;
    this.#scenario = createScenario();

    this.#engine = createEngine(this.#scenario, this.options.dispatch);
    this.#initialScenario = this.#describeScenario();
    this.#orchestrator = this.#createOrchestrator();
  }

  #createOrchestrator(): OperationalEventOrchestrator | undefined {
    if (!this.options.dispatch) return undefined;
    const { graph, orders, vehicles } = this.#scenario;
    return new OperationalEventOrchestrator({
      engine: this.#engine, graph, orders, vehicles, ...PRODUCT_POLICIES,
    });
  }

  getScenario(): ScenarioDto {
    // The initial plan must remain readable even after its roads have closed.
    return structuredClone(this.#initialScenario);
  }

  #describeScenario(): ScenarioDto {
    const scenario =
      this.#scenario;

    return {
      name: scenario.name,
      ...(this.#network ? { network: this.#network } : {}),

      depot: {
        id: scenario.depot.id,
        name: scenario.depot.name,
        nodeId: scenario.depot.nodeId,
      },

      nodes: scenario.nodes.map(
        (node) => ({ ...node }),
      ),

      edges: scenario.edges.map(
        (edge) => ({ ...edge }),
      ),

      vehicles:
        scenario.vehicles.map(
          (vehicle) => ({
            id: vehicle.id,
            label: vehicle.label,
            capacity: vehicle.capacity,
          }),
        ),

      orders:
        scenario.orders.map(
          (order) => ({
            id: order.id,
            nodeId: order.nodeId,
            demand: order.demand,
          }),
        ),

      routes:
        this.#buildRouteDtos(
          scenario.orders,
        ),

      unassignedOrders:
        scenario.plan.unassigned.map(
          (entry) => ({
            orderId: entry.orderId,
            reason: entry.reason,
          }),
        ),

      serviceTimePerStop:
        scenario.serviceTimePerStop,
    };
  }

  getState(): SimulationStateDto {
    if (this.#orchestrator) {
      return dispatchState(this.#scenario, this.#engine, this.#orchestrator, this.#timeline.length);
    }
    return toStateDto(
      this.#engine.getState(),
      this.#scenario.orders,
      this.#scenario.plan.routes,
      this.#engine.getEvents().length,
    );
  }

  getEvents(
    sinceSeq = 0,
  ): EventsDto {
    if (
      !Number.isInteger(
        sinceSeq,
      ) ||
      sinceSeq < 0
    ) {
      throw new ApiError(
        400,
        `sinceSeq must be a non-negative integer, got ${String(sinceSeq)}`,
      );
    }

    if (this.#orchestrator) {
      return {
        events: this.#timeline.slice(sinceSeq).map((event) => ({ ...event })),
        nextSeq: this.#timeline.length,
      };
    }
    const all = this.#engine.getEvents();
    return { events: all.slice(sinceSeq).map(toEventDto), nextSeq: all.length };
  }

  start(): {
    state: SimulationStateDto;
    events: EventsDto;
  } {
    if (
      this.#engine.getState()
        .status !== "not_started"
    ) {
      throw new ApiError(
        409,
        "Simulation has already been started",
      );
    }

    const sinceSeq = this.#eventCount();

    this.#engine.start();
    this.#recordSystemEvents();

    return {
      state: this.getState(),
      events:
        this.getEvents(
          sinceSeq,
        ),
    };
  }

  advance(
    delta: number,
  ): {
    state: SimulationStateDto;
    events: EventsDto;
  } {
    if (
      typeof delta !== "number" ||
      !Number.isFinite(delta) ||
      delta < 0
    ) {
      throw new ApiError(
        400,
        `delta must be a non-negative finite number, got ${String(delta)}`,
      );
    }

    if (
      this.#engine.getState()
        .status === "not_started"
    ) {
      throw new ApiError(
        409,
        "Simulation has not been started; POST /api/simulation/start first",
      );
    }

    const sinceSeq = this.#eventCount();

    if (this.#orchestrator) {
      const target = this.#engine.getState().simTime + delta;
      if (target > Number.MAX_SAFE_INTEGER) throw new ApiError(400, "Simulation time is out of range");
      const { departures } = this.#orchestrator.advanceTo(target);
      this.#recordSystemEvents();
      if (departures.length) this.#recordDecision(departures.map(assignmentText).join(" · "));
    } else {
      this.#engine.advanceBy(delta);
    }

    return {
      state: this.getState(),
      events:
        this.getEvents(
          sinceSeq,
        ),
    };
  }

  reset(network: unknown = this.#network): {
    state: SimulationStateDto;
    events: EventsDto;
  } {
    // Validate and build before replacing anything in the shared session.
    if (network !== undefined && (!this.#network ||
        (network !== "greater-noida" && network !== "synthetic"))) {
      throw new ApiError(400, "Unknown or unavailable demo network");
    }
    const next = network === "greater-noida" ? createGreaterNoidaScenario() : this.createScenario();
    this.#network = network;
    this.#scenario = next;

    this.#engine = createEngine(this.#scenario, this.options.dispatch);
    this.#initialScenario = this.#describeScenario();
    this.#orchestrator = this.#createOrchestrator();
    this.#timeline = [];
    this.#engineCursor = 0;
    this.#commandNumber = 0;
    this.#customIds.clear();

    return {
      state: this.getState(),
      events:
        this.getEvents(0),
    };
  }

  #eventCount(): number {
    return this.#orchestrator ? this.#timeline.length : this.#engine.getEvents().length;
  }

  // Live cursors count commands and decisions as well as engine events.
  #recordSystemEvents(): void {
    if (!this.#orchestrator) return;
    const events = this.#engine.getEvents();
    for (const event of events.slice(this.#engineCursor)) {
      const detail = event.type === "vehicle.dispatched"
        ? "Trip " + event.tripNumber + " · " + event.orderIds.join(", ")
        : event.type === "vehicle.waiting" ? "Until t=" + event.untilSimTime : "";
      this.#timeline.push({ ...toEventDto(event), source: "system", detail, seq: this.#timeline.length });
    }
    this.#engineCursor = events.length;
  }

  #recordDecision(detail: string): void {
    this.#timeline.push({
      seq: this.#timeline.length, simTime: this.#engine.getState().simTime,
      type: "dispatch.decision", source: "decision", detail,
      vehicleId: null, orderId: null, nodeId: null, edgeId: null,
    });
  }

  #runningDispatch(): OperationalEventOrchestrator {
    if (!this.#orchestrator) throw new ApiError(409, "Live dispatch is disabled");
    if (this.#engine.getState().status !== "running") throw new ApiError(409, "Start a run first");
    return this.#orchestrator;
  }

  sendEvent(body: unknown) {
    const orchestrator = this.#runningDispatch();
    const since = this.#timeline.length;
    let number = this.#commandNumber + 1;
    while (this.#customIds.has("dispatch-" + number)) number++;
    const generatedId = "dispatch-" + number;
    const event = readCommand(body, this.#engine.getState().simTime, generatedId);
    const result = orchestrator.handle(event);
    const { processing } = result;
    if (processing.status === "rejected") {
      const conflict = ["ORDER_IN_SERVICE", "ORDER_ALREADY_DELIVERED", "DUPLICATE_ORDER_ID", "DUPLICATE_EVENT_ID", "EDGE_CLOSED"];
      throw new ApiError(conflict.includes(processing.reason) ? 409 : 400, processing.reason + ": " + processing.detail);
    }
    if (processing.status === "time_not_reached") throw new ApiError(409, processing.reason);
    if (event.id === generatedId) this.#commandNumber = number;
    else this.#customIds.add(event.id);
    this.#timeline.push(operatorEvent(event, since));
    this.#recordSystemEvents();
    this.#recordDecision(decisionText(result));
    return {
      event, status: processing.status, repair: result.repair, delayedReturns: result.delayedReturns,
      state: this.getState(), events: this.getEvents(since),
    };
  }

  close() {
    const orchestrator = this.#runningDispatch();
    if (!this.getState().dispatch?.canClose) {
      throw new ApiError(409, "Finish active trips, scheduled work and blocked routes before closing");
    }
    const since = this.#timeline.length;
    orchestrator.close();
    this.#recordSystemEvents();
    return { state: this.getState(), events: this.getEvents(since) };
  }

  #buildRouteDtos(
    orders: readonly Order[],
  ): readonly RouteDto[] {
    const orderMap =
      new Map(
        orders.map(
          (order) => [
            order.id,
            order,
          ],
        ),
      );

    return this.#scenario.plan.routes.map(
      (route) => {
        const expansion =
          expandRoute(
            route,
            orderMap,
            this.#scenario.depot.nodeId,
            this.#scenario.graph,
          );

        if (!expansion.ok) {
          throw new Error(
            `Cannot expand route ${route.id}: ${expansion.reason}; ${expansion.detail}`,
          );
        }

        return toRouteDto(
          route,
          expansion.expanded,
          orders,
        );
      },
    );
  }
}

function createEngine(
  scenario: DemoScenario,
  live = false,
): SimulationEngine {
  return new SimulationEngine({
    closedEdgePolicy: live ? "block" : "stall",
    graph: scenario.graph,
    depot: scenario.depot,
    routes: scenario.plan.routes,
    orders: scenario.orders,
    vehicles: scenario.vehicles,
    serviceTimePerStop:
      scenario.serviceTimePerStop,
  });
}