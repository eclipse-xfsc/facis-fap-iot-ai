# SPDX-License-Identifier: Apache-2.0
# XFSC kubernetes-operator (20-wstack.sh security): its webhook only sees the W-Stack namespaces,
# not the rest of the cluster. Rendered with the site's values.
kubernetes-operator:
  webhook:
    namespaceSelector:
      matchExpressions:
        - key: kubernetes.io/metadata.name
          operator: In
          values: [security, infrastructure, ${WSTACK_NAMESPACE}, ${TENANT}]
