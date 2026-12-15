const KERNEL_PACKAGE_NAME = "agent-cli-kernel";
const CATALOG_PREFIX = "catalog:";
const DEFAULT_CATALOG_NAME = "default";
const PACKAGE_FILE = "package.json";
const KERNEL_PIN_SPECIFIER_PATTERN = /^[^#]+#([0-9a-f]{40})$/;
const FULL_COMMIT = "a full 40-character commit (#<40-hex>)";

export type KernelPinSource =
  | { readonly kind: "dependency" }
  | { readonly kind: "catalog"; readonly location: string };

export type ResolvedKernelPin =
  | {
      readonly status: "resolved";
      readonly commit: string;
      readonly source: KernelPinSource;
    }
  | {
      readonly status: "missing";
      readonly source: KernelPinSource;
    }
  | {
      readonly status: "invalid";
      readonly value: unknown;
      readonly source: KernelPinSource;
    }
  | {
      readonly status: "malformed";
      readonly location: string;
      readonly value: unknown;
    }
  | {
      readonly status: "duplicated";
      readonly locations: readonly [string, string];
    };

export type KernelPinRefusal = Exclude<
  ResolvedKernelPin,
  { readonly status: "resolved" }
>;

export interface KernelPinRefusalText {
  readonly cause: string;
  readonly repair: string;
}

type RecordField =
  | { readonly status: "absent" }
  | {
      readonly status: "present";
      readonly entries: ReadonlyMap<string, unknown>;
    }
  | { readonly status: "malformed"; readonly value: unknown };

interface CatalogField {
  readonly field: RecordField;
  readonly location: string;
}

type SelectedCatalogContainer =
  | { readonly status: "absent"; readonly location: string }
  | {
      readonly status: "present";
      readonly location: string;
      readonly entries: ReadonlyMap<string, unknown>;
    }
  | {
      readonly status: "malformed";
      readonly location: string;
      readonly value: unknown;
    };

interface CatalogScope {
  readonly workspaces: ReadonlyMap<string, unknown> | undefined;
  readonly packageFields: ReadonlyMap<string, unknown>;
}

function readRecordField(
  parent: ReadonlyMap<string, unknown> | undefined,
  key: string,
): RecordField {
  if (parent === undefined || !parent.has(key)) {
    return { status: "absent" };
  }
  const value = parent.get(key);
  if (value === undefined) {
    return { status: "absent" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { status: "malformed", value };
  }
  return {
    status: "present",
    entries: new Map<string, unknown>(Object.entries(value)),
  };
}

function readWorkspacesField(
  packageFields: ReadonlyMap<string, unknown>,
): RecordField {
  if (Array.isArray(packageFields.get("workspaces"))) {
    return { status: "absent" };
  }
  return readRecordField(packageFields, "workspaces");
}

function containerOf(catalog: CatalogField): SelectedCatalogContainer {
  switch (catalog.field.status) {
    case "malformed":
      return {
        status: "malformed",
        location: catalog.location,
        value: catalog.field.value,
      };
    case "present":
      return {
        status: "present",
        location: catalog.location,
        entries: catalog.field.entries,
      };
    case "absent":
      return { status: "absent", location: catalog.location };
    default: {
      const unhandled: never = catalog.field;
      return unhandled;
    }
  }
}

function selectCatalogContainer(options: {
  readonly primary: CatalogField;
  readonly fallback: CatalogField;
}): SelectedCatalogContainer {
  if (options.primary.field.status !== "absent") {
    return containerOf(options.primary);
  }
  const fallback = containerOf(options.fallback);
  return fallback.status === "absent"
    ? { status: "absent", location: options.primary.location }
    : fallback;
}

function pinFrom(value: unknown, source: KernelPinSource): ResolvedKernelPin {
  const commit =
    typeof value === "string"
      ? KERNEL_PIN_SPECIFIER_PATTERN.exec(value)?.[1]
      : undefined;
  return commit === undefined
    ? { status: "invalid", value, source }
    : { status: "resolved", commit, source };
}

function kernelEntryOf(container: SelectedCatalogContainer): unknown {
  return container.status === "present"
    ? container.entries.get(KERNEL_PACKAGE_NAME)
    : undefined;
}

function readCatalogEntry(
  container: SelectedCatalogContainer,
): ResolvedKernelPin {
  if (container.status === "malformed") {
    return {
      status: "malformed",
      location: container.location,
      value: container.value,
    };
  }
  const source = { kind: "catalog", location: container.location } as const;
  const entry = kernelEntryOf(container);
  return entry === undefined
    ? { status: "missing", source }
    : pinFrom(entry, source);
}

function selectDefaultCatalog(scope: CatalogScope): SelectedCatalogContainer {
  return selectCatalogContainer({
    primary: {
      field: readRecordField(scope.workspaces, "catalog"),
      location: "workspaces.catalog",
    },
    fallback: {
      field: readRecordField(scope.packageFields, "catalog"),
      location: "catalog",
    },
  });
}

function selectNamedCatalog(
  scope: CatalogScope,
  catalogName: string,
): SelectedCatalogContainer {
  const catalogs = selectCatalogContainer({
    primary: {
      field: readRecordField(scope.workspaces, "catalogs"),
      location: "workspaces.catalogs",
    },
    fallback: {
      field: readRecordField(scope.packageFields, "catalogs"),
      location: "catalogs",
    },
  });
  const namedLocation = `${catalogs.location}.${catalogName}`;
  switch (catalogs.status) {
    case "malformed":
      return catalogs;
    case "absent":
      return { status: "absent", location: namedLocation };
    case "present":
      return containerOf({
        field: readRecordField(catalogs.entries, catalogName),
        location: namedLocation,
      });
    default: {
      const unhandled: never = catalogs;
      return unhandled;
    }
  }
}

function resolveDefaultCatalogPin(scope: CatalogScope): ResolvedKernelPin {
  const catalog = selectDefaultCatalog(scope);
  const named = selectNamedCatalog(scope, DEFAULT_CATALOG_NAME);
  for (const container of [catalog, named]) {
    if (container.status === "malformed") {
      return readCatalogEntry(container);
    }
  }
  const listed = [catalog, named].filter(
    (container) => kernelEntryOf(container) !== undefined,
  );
  const [first, second] = listed;
  if (first !== undefined && second !== undefined) {
    return {
      status: "duplicated",
      locations: [first.location, second.location],
    };
  }
  const reported =
    first ??
    (catalog.status === "absent" && named.status === "present"
      ? named
      : catalog);
  return readCatalogEntry(reported);
}

export function resolveKernelPin(
  packageFields: ReadonlyMap<string, unknown>,
): ResolvedKernelPin {
  const dependenciesField = readRecordField(packageFields, "dependencies");
  const value =
    dependenciesField.status === "present"
      ? dependenciesField.entries.get(KERNEL_PACKAGE_NAME)
      : undefined;
  if (value === undefined) {
    return { status: "missing", source: { kind: "dependency" } };
  }
  if (typeof value !== "string" || !value.startsWith(CATALOG_PREFIX)) {
    return pinFrom(value, { kind: "dependency" });
  }
  const workspacesField = readWorkspacesField(packageFields);
  if (workspacesField.status === "malformed") {
    return {
      status: "malformed",
      location: "workspaces",
      value: workspacesField.value,
    };
  }
  const scope: CatalogScope = {
    workspaces:
      workspacesField.status === "present"
        ? workspacesField.entries
        : undefined,
    packageFields,
  };
  const catalogName = value.slice(CATALOG_PREFIX.length).trim();
  if (catalogName === "" || catalogName === DEFAULT_CATALOG_NAME) {
    return resolveDefaultCatalogPin(scope);
  }
  return readCatalogEntry(selectNamedCatalog(scope, catalogName));
}

function entryName(source: KernelPinSource): string {
  switch (source.kind) {
    case "dependency":
      return `dependency "${KERNEL_PACKAGE_NAME}"`;
    case "catalog":
      return `${source.location}["${KERNEL_PACKAGE_NAME}"]`;
    default: {
      const unhandled: never = source;
      return unhandled;
    }
  }
}

function placeName(source: KernelPinSource): string {
  switch (source.kind) {
    case "dependency":
      return PACKAGE_FILE;
    case "catalog":
      return `${source.location} of ${PACKAGE_FILE}`;
    default: {
      const unhandled: never = source;
      return unhandled;
    }
  }
}

export function kernelPinRefusalText(
  refusal: KernelPinRefusal,
): KernelPinRefusalText {
  switch (refusal.status) {
    case "missing":
      return {
        cause:
          refusal.source.kind === "dependency"
            ? `${PACKAGE_FILE} has no dependencies.${KERNEL_PACKAGE_NAME} Pin`
            : `${PACKAGE_FILE} ${entryName(refusal.source)} is missing`,
        repair: `add "${KERNEL_PACKAGE_NAME}" pinned to ${FULL_COMMIT} in ${placeName(refusal.source)}`,
      };
    case "invalid":
      return {
        cause: `${PACKAGE_FILE} ${entryName(refusal.source)} (${JSON.stringify(refusal.value)}) is not pinned to a full 40-character commit`,
        repair: `pin "${KERNEL_PACKAGE_NAME}" to ${FULL_COMMIT} in ${placeName(refusal.source)}`,
      };
    case "malformed": {
      const shape =
        refusal.location === "workspaces"
          ? "a JSON object or array"
          : "a JSON object";
      return {
        cause: `${PACKAGE_FILE} ${refusal.location} (${JSON.stringify(refusal.value)}) must be ${shape}`,
        repair: `set ${refusal.location} in ${PACKAGE_FILE} to ${shape} so "${KERNEL_PACKAGE_NAME}" resolves to ${FULL_COMMIT}`,
      };
    }
    case "duplicated": {
      const [first, second] = refusal.locations;
      return {
        cause: `${PACKAGE_FILE} lists "${KERNEL_PACKAGE_NAME}" in both ${first} and ${second}, which Bun refuses`,
        repair: `keep "${KERNEL_PACKAGE_NAME}" in only one of ${first} and ${second} of ${PACKAGE_FILE}, pinned to ${FULL_COMMIT}`,
      };
    }
    default: {
      const unhandled: never = refusal;
      return unhandled;
    }
  }
}
