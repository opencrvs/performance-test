# General informaiton

Goal of this helm chart is to provide developer and tester a way to run performance data generator on remote server.

Helm chart creates one time kubernetes job to generate data.

# What the job needs

The generator builds each declaration from the event configurations of the
running OpenCRVS. To get the configurations, the generator logs in through the
gateway. Then it calls `event.config.get` on the events service. Each record
gets a random event from all the events in the configurations.

- The job must run in the same namespace as OpenCRVS. By default, the job uses
  the addresses `http://gateway:7070` and `http://events:5555` (`env.gatewayUrl`
  and `env.eventsUrl`), and these short names resolve only in that namespace.
  The `data-generator.yml` workflow of the infrastructure repository installs
  the chart with
  `--namespace "opencrvs-${ENV}"`.
- The job logs in as the seeded user `r.flnrtzbz`, with the password `test`
  and the code `000000`.
- The job stores the files of the records in the bucket of the documents
  service. It reads the credentials from the secret that the documents service
  reads, `s3-opencrvs-users` by default. Set `s3.endpoint` to the object store
  of the environment, e.g.
  `http://rustfs-0.rustfs.opencrvs-deps-perftest.svc.cluster.local:3535`.

# Values

Create you own `values.yaml` using values.yaml as reference.

# Install/Upgrade from your laptop

Example of custom generate-data.yaml file\*\*

```yaml
postgres:
  user: events_app
  password: plain_text_password
  host: postgres-0.postgres.opencrvs-deps-prod.svc.cluster.local

env:
  batchSize: 100
  sleepMs: 0
  count: 1000
```

**Install/upgrade command**

```
helm upgrade \
  --install \
  --namespace opencrvs-<environment> \
  -f generate-data.yaml \
  generate-data-job chart/performance-test/
```

# Install/Upgrade from GitHub Actions workflow

**Example for CI/CD**

```yaml
env:
  batchSize: 100
  sleepMs: 0
  count: 1000
```

**Install/upgrade command**

Please create all required secrets/variables before adding this code snipped to GitHub actions

```
helm upgrade \
  --install \
  -f generate-data.yaml \
  --set postgres.user=${{ secrets.POSTGRES_USER }} \
  --set postgres.password=${{ secrets.POSTGRES_PASSWORD }} \
  --set postgres.host=${{ vars.POSTGRES_HOSTNAME }} \
  generate-data-job oci://ghcr.io/opencrvs/performance-test:0.1.0
```
