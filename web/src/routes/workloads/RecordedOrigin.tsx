import type { ReactNode } from 'react';
import type { DockerContainer } from '@/api/types';
import { ObjectColumns } from '@/components/object/ObjectWorkspace';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { Value } from '@/components/semantic/UnknownValue';
import {
  LABEL_CONFIG_FILES, LABEL_CONFIG_HASH, LABEL_CONTAINER_NUMBER, LABEL_PROJECT,
  LABEL_SERVICE, LABEL_WORKING_DIR,
} from '@/domain/workloads';
import {
  configFiles, exactContainer, imageReference, localPath, projectName, recordedLabel, serviceName, softwareSource,
} from './originFields';
import styles from './WorkloadDetail.module.css';

export function RecordedOrigin({ container: c, observation }: { container: DockerContainer; observation: ReactNode }) {
  const { labels, image } = c;
  const project = recordedLabel(labels[LABEL_PROJECT], projectName);
  const identified = exactContainer(c);
  const imageId = image.image_id?.trim() ? image.image_id : null;

  function field(label: string, key: string, format?: RegExp) {
    const { text, reason } = recordedLabel(labels[key], format);
    return <KeyValue label={label}>{reason ?? <Value value={text} mono />}</KeyValue>;
  }

  return <ObjectColumns main={<>
    <Plate>
      <PlateHead title="Recorded origin" level={3} meta="selected container" />
      <PlateBody>
        <KeyValueList>
          <KeyValue label="Object ID"><Value value={c.object_id} mono /></KeyValue>
          <KeyValue label="Docker ID"><Value value={c.container_id} mono /></KeyValue>
        </KeyValueList>
        {!identified ? <p className={styles.networkContext}>
          Origin unknown. The record does not confirm a matching full Docker ID.
        </p> : !c.observation ? <p className={styles.networkContext}>
          Origin unknown. No container observation is available.
        </p> : <>
          <KeyValueList>
            <KeyValue label="Image reference">
              <Value value={imageReference(image.reference) ?? 'Not recorded'} mono />
            </KeyValue>
            <KeyValue label="Engine image ID">
              {!imageId ? 'Not recorded' : /^sha256:[a-f0-9]{64}$/.test(imageId)
                ? <Value value={imageId} mono /> : 'Full SHA-256 ID unavailable'}
            </KeyValue>
          </KeyValueList>
          <p className={styles.labelNote}>
            Tags can move. Compare immutable Engine image IDs, not names or tags.
            This record does not verify live contents or reachability.
          </p>
        </>}
      </PlateBody>
    </Plate>
    {identified && c.observation &&
      <Plate>
        <PlateHead title={project.text ? 'Compose declaration' : 'Declaration unknown'} level={3} meta="container labels" />
        <PlateBody>
          <KeyValueList>
            {field('Project', LABEL_PROJECT, projectName)}
            {field('Service', LABEL_SERVICE, serviceName)}
            {field('Replica no.', LABEL_CONTAINER_NUMBER, /^\d+$/)}
            {field('Config files', LABEL_CONFIG_FILES, configFiles)}
            {field('Working dir', LABEL_WORKING_DIR, localPath)}
            {field('Config hash', LABEL_CONFIG_HASH, /^[a-f0-9]{1,64}$/i)}
          </KeyValueList>
          <p className={styles.labelNote}>
            The service config hash is not a source revision. No declaration file was read.
            These labels cannot identify a deployment event, credential or LocalPlane Change.
          </p>
        </PlateBody>
      </Plate>
    }
  </>} side={<>
    {observation}
    {identified && c.observation &&
      <Plate>
        <PlateHead title="Software origin" level={3} meta="OCI labels on the container" />
        <PlateBody>
          <KeyValueList>
            <KeyValue label="Source">{softwareSource(labels['org.opencontainers.image.source'])}</KeyValue>
            {field('Revision', 'org.opencontainers.image.revision', /^(?:[a-f0-9]{7,40}|[a-f0-9]{64})$/i)}
          </KeyValueList>
          <p className={styles.labelNote}>
            These self-reported labels describe packaged software, not the deployment source.
            Container labels can override image labels. No image inspection or build attestation verifies the revision here.
          </p>
          <div className={styles.networkContext}>
            Selected container labels only · {c.labels_dropped} dropped by the provider.
            This view omits full source addresses and other URL labels, even if stored.
            Missing labels leave the origin uncertain.
          </div>
        </PlateBody>
      </Plate>
    }
  </>} />;
}
