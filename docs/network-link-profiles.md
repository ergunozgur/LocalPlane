# NetworkManager link profiles

Open **Network → Interfaces → Design link profiles**. This creates local `.nmconnection`
downloads, not a saved host configuration, activation, connectivity check or rollback.
There is no active-profile edit. Closing the designer discards the draft.

Use **Observe network** for a complete, current inventory. A reread clears port choices
and downloads. Export requires reported inventory and selected link ages plus time
since the read to be under one minute. This does not guarantee that the host stayed
unchanged. Select by object ID. Only unambiguous, device-backed Ethernet links with
strong identity and no reported controller qualify.
Another configuration manager does not prevent export. Check the warning beside
the port and preview: if activated later, the settings may be replaced by that manager.
Stored names and reported controller names are reserved, including retained history.
An unreported master does not prove a port is free.

The files bind by interface name, not hardware identity. To check a binding, paste
the preview's object ID into **Find interfaces** and open the matching interface in
a new tab. Compare **Identity basis** and **Identity value** with the intended device
or slot. Neither the MAC nor the device path is copied into the keyfile.

- Ethernet: set MTU (576–9216 bytes; at least 1280 with IPv6) and negotiate, advertise
  one BASE-T mode or force 10/100 with explicit duplex. Check NIC and peer support.
- VLAN: use a new name, Ethernet parent and 802.1Q ID 1–4094. Verify trunk and parent/tag
  availability separately: this inventory doesn't expose existing VLAN pairs.
- Bridge: select members and STP explicitly. Check for physical loops even with STP.
- Bond: select at least two members, active-backup or 802.3ad, and MII carrier polling
  (50–10000 ms). LACP needs compatible links and switch configuration.

Choose automatic or disabled addressing per family. No static settings, credentials,
routes or DNS are copied. Automatic addressing can supply routes and DNS. For example,
previewing `br-lab` with `enp1s0` and `enp2s0` yields one bridge profile and two Ethernet
port profiles linked by the bridge UUID. Only the bridge owns IP settings.

Review and download **every file from one preview**. Each preview has fresh UUIDs;
filenames repeat. Match each port's `master` to the controller UUID. Autoconnect and
automatic controller port activation are off. Installing and activating are separate,
external steps. Each port needs separate activation; the controller alone may have
no carrier. Port activation can start a controller and displace existing addressing.
Before use, recheck name-to-device bindings, retained management intent, profile
conflicts and file permissions. Keep previous profiles and independent console access
to restore them. Never overwrite existing files. Verify addressing, routes, DNS and
access separately after activation.
The keyfiles target NetworkManager 1.46; offline parsing does not prove host support.
