# CodiMD Helm Chart

Deploy CodiMD to Kubernetes using an existing PostgreSQL database and a hostPath-backed PV/PVC for uploads. No PostgreSQL instance is deployed by this chart.

## Build image

```sh
docker build -f deployments/Dockerfile \
  --build-arg RUNTIME=hackmdio/runtime:16.20.2-35fe7e39 \
  --build-arg BUILDPACK=hackmdio/buildpack:16.20.2-35fe7e39 \
  -t codimd-local:dev .
```

Load the image into your Kubernetes cluster, then deploy:

```sh
helm upgrade --install codimd ./charts/codimd --namespace codimd --create-namespace
```

Configure `database.host`, `database.port`, `database.name`, `database.user`, and `database.password` in values or a private override file. The sample password is not suitable for production. Replace `sessionSecret` before exposing the service. Helm release metadata may retain supplied secrets.

## Durable multi-Pod deployment

For asynchronous issuance, set `noteOT.peerRouting.provider.executable` to the absolute path of a trusted program packaged in the app image and set `provider.caSecret` to a Secret containing `ca.crt`. Leave `peerRouting.secrets` empty in this mode. The chart mounts only the CA. The program receives one JSON argument with `namespace`, `podUID`, `processBootID` and `servername`. It must obtain a fresh leaf for that boot and return one JSON object with PEM `key` and `cert` on stdout within 10 seconds. The app validates the key and performs a local mutual TLS handshake using the configured CA before registering membership and fingerprint. The provider executable is trusted code inside the workload. A separate trusted issuer must authenticate the workload independently of the JSON claims and retain custody of the CA signing key.

For the bundled provider, use the image's absolute path to `bin/note-peer-boot-provider.js`, and set `provider.issuerUrl`, `provider.issuerAudience` and `provider.issuerCASecret`. The issuer URL must use HTTPS and end in `/v1/note-peer/issue`. The issuer HTTPS certificate must match that URL and chain to the issuer CA Secret. This trust anchor is independent of the peer CA Secret. The chart projects a separate Pod-bound token for the issuer audience. The provider creates the leaf private key locally.

Run the issuer separately with `node bin/note-peer-issuer.js` in an image with OpenSSL 3. Give its dedicated ServiceAccount permission to create TokenReviews. Set `HACKMD_NOTE_ISSUER_NAMESPACE`, `HACKMD_NOTE_ISSUER_PEER_SERVICE_ACCOUNT`, `HACKMD_NOTE_ISSUER_AUDIENCE`, and `HACKMD_NOTE_ISSUER_PEER_SERVER_NAME` to match the release. Configure `HACKMD_NOTE_ISSUER_TLS_CERT_FILE` and `HACKMD_NOTE_ISSUER_TLS_KEY_FILE` for HTTPS, plus `HACKMD_NOTE_ISSUER_CA_CERT_FILE` and `HACKMD_NOTE_ISSUER_CA_KEY_FILE` for leaf signing. The issuer listens on port 8443 by default. The signer issues seven-day leaves. The current provider issues only on startup, and live renewal remains open.

### Operator-managed static credentials

Enable `writeFence.enabled`, `noteOT.enabled` and `noteOT.peerRouting.enabled`, set `replicaCount`, and supply `writeFence.sharedUploadsClaim`, `writeFence.participantSecret`, `noteOT.peerRouting.serverName` and `noteOT.peerRouting.secrets` (one distinct Secret name per slot). Each peer slot is a separate single-replica Recreate Deployment under a common Service and inventory selector. Each peer Secret must contain `tls.key`, `tls.crt`, `ca.crt`; the leaf certificate must support client and server authentication, match the configured server name, and have a unique fingerprint. Distinct Secret names alone do not prove distinct certificates. The database permanently binds fingerprints to exact process boots: **a restart or replacement requires a fresh leaf certificate**, even if the Pod UID is unchanged. Automatic issuance and restart recovery are not supplied by this chart; arrange trusted external provisioning before enabling this mode. Never reuse a retired certificate or weaken the fingerprint registry. Changing between legacy and peer-slot Deployments requires an operator-controlled maintenance cutover; do not assume a live Helm upgrade is safe.

The peer ServiceAccount can list Pods in its own namespace only. Network policy must permit the Kubernetes API TLS endpoint, database, HTTP ingress, peer TCP port, and participant control traffic from authorized controller Pods; the chart does not automatically widen egress. The peer and participant ports are not exposed by the application Service. Use a verified shared uploads PVC (RWX for multi-node operation); the chart cannot prove storage semantics from a claim name. Use `service.type=ClusterIP` behind an Ingress to avoid fixed NodePort conflicts. Managed environment variables cannot be overridden via `extraEnv`.

Uploads use `uploads.persistence.hostPath` on the Kubernetes node and mount into `/home/hackmd/app/public/uploads` in the container. The PV uses `Retain`; hostPath is node-local, so schedule the Pod on the node where this path exists. Ensure the directory is writable by the CodiMD process.

## Native runtime configuration

`native-values.example.json` records the reviewed non-secret N4.3 resource
specifications for Default/codimd. It is a starting point for rendering.
It does not contain credentials and is not an upgrade command.

Enable `nativeRuntime` to render the explicitly supplied ServiceAccount, Role,
RoleBinding, NetworkPolicy, PV and PVC resources. Bind the application to the
existing uploads claim using `writeFence.sharedUploadsClaim`, and set the
participant Secret and immutable image digest in the release values.

Before adopting existing resources, compare Helm ownership, immutable PV/PVC
bindings and the existing release manifest. Switching away from a
Helm-managed Secret can cause Helm to delete that Secret. Preserve ownership
and credentials through a reviewed migration before upgrading. Never put
private keys or database passwords in values. New installations require
separately provisioned Secrets and valid trust enrollment.

For the existing Default/codimd release, use
`native-values.default-codimd.json` with the private existing release values.
This overlay preserves the reviewed restricted Pod specification and
existing Helm-managed application Secret. It is specific to this deployment.
The chart requires API tokens and host namespaces to be disabled for this
Pod specification and restricted security contexts for its containers.
Adopted native resources retain their data during Helm rollback.
Use client-side updates for the existing release after reviewing the render.
See the CLI repository's `docs/native-k0s-n5.md` for the acceptance record.
