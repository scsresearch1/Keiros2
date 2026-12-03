import { EmptyHint, PageHeader, Panel } from '../ui/primitives'

export function AiWorkflowPage() {
  return (
    <>
      <PageHeader
        title="AI workflow"
        subtitle="Choose Coordinate Generate or Route Generate from the menu."
      />
      <Panel title="Workflows">
        <EmptyHint text="Open Coordinate Generate or Route Generate under AI workflow." />
      </Panel>
    </>
  )
}

export function CoordinateGeneratePage() {
  return (
    <>
      <PageHeader
        title="Coordinate Generate"
        subtitle="Generate locked coordinates for a complex with AI."
      />
      <Panel title="Coordinate generate">
        <EmptyHint text="Coordinate generation is not set up yet." />
      </Panel>
    </>
  )
}

export function RouteGeneratePage() {
  return (
    <>
      <PageHeader
        title="Route Generate"
        subtitle="Generate inside-complex routes with AI."
      />
      <Panel title="Route generate">
        <EmptyHint text="Route generation is not set up yet." />
      </Panel>
    </>
  )
}
