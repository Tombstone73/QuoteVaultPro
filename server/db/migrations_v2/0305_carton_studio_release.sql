-- MAIN shipped 0303 and 0304 without DEV's 0302. Append after both ledgers.
DO $carton_release$
BEGIN
 IF to_regclass('carton_settings') IS NOT NULL THEN
   -- Existing DEV installs already have the complete 0302 schema.
   PERFORM 'carton_material_profiles'::regclass, 'carton_designs'::regclass,
           'carton_design_revisions'::regclass, 'carton_favorites'::regclass,
           'carton_design_links'::regclass, 'carton_guard_history()'::regprocedure;
   RETURN;
 END IF;
CREATE TABLE carton_settings (
 organization_id varchar PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
 enabled boolean NOT NULL DEFAULT true,
 settings jsonb, next_number integer NOT NULL DEFAULT 1
);
CREATE TABLE carton_material_profiles (
 organization_id varchar NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
 id uuid NOT NULL, material_id varchar REFERENCES materials(id) ON DELETE SET NULL,
 profile jsonb NOT NULL,
 PRIMARY KEY(organization_id,id)
);
CREATE INDEX carton_profile_material_idx ON carton_material_profiles(organization_id,material_id);
CREATE TABLE carton_designs (
 organization_id varchar NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
 id uuid NOT NULL DEFAULT gen_random_uuid(), number integer NOT NULL, revision integer NOT NULL DEFAULT 1,
 archived boolean NOT NULL DEFAULT false, created_by varchar NOT NULL REFERENCES users(id),
 created_at timestamptz NOT NULL DEFAULT now(), modified_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(organization_id,id), UNIQUE(organization_id,number)
);
CREATE INDEX carton_library_idx ON carton_designs(organization_id,archived,modified_at DESC,id);
CREATE TABLE carton_design_revisions (
 organization_id varchar NOT NULL, design_id uuid NOT NULL, revision integer NOT NULL CHECK(revision>=1),
 snapshot jsonb NOT NULL,thumbnail text NOT NULL,modified_by varchar NOT NULL REFERENCES users(id),
 modified_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(organization_id,design_id,revision),
 FOREIGN KEY(organization_id,design_id) REFERENCES carton_designs(organization_id,id) ON DELETE CASCADE
);
ALTER TABLE carton_designs ADD CONSTRAINT carton_current_revision_fk
 FOREIGN KEY(organization_id,id,revision) REFERENCES carton_design_revisions(organization_id,design_id,revision) DEFERRABLE INITIALLY DEFERRED;
CREATE FUNCTION carton_guard_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM organizations WHERE id=OLD.organization_id) THEN RETURN OLD; END IF;
 RAISE EXCEPTION 'Carton revisions are immutable';
END $$;
CREATE TRIGGER carton_history_guard BEFORE UPDATE OR DELETE ON carton_design_revisions FOR EACH ROW EXECUTE FUNCTION carton_guard_history();
CREATE TABLE carton_favorites (
 organization_id varchar NOT NULL,user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,design_id uuid NOT NULL,
 PRIMARY KEY(organization_id,user_id,design_id), FOREIGN KEY(organization_id,design_id) REFERENCES carton_designs(organization_id,id) ON DELETE CASCADE
);
CREATE TABLE carton_design_links (
 organization_id varchar NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),design_id uuid NOT NULL,revision integer NOT NULL,
 order_id varchar REFERENCES orders(id) ON DELETE CASCADE, customer_id varchar REFERENCES customers(id) ON DELETE CASCADE,
 created_by varchar NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(organization_id,id),CHECK(num_nonnulls(order_id,customer_id)=1),
 FOREIGN KEY(organization_id,design_id,revision) REFERENCES carton_design_revisions(organization_id,design_id,revision) ON DELETE CASCADE
);
CREATE UNIQUE INDEX carton_order_link_idx ON carton_design_links(organization_id,order_id,design_id,revision);
CREATE UNIQUE INDEX carton_customer_link_idx ON carton_design_links(organization_id,customer_id,design_id,revision);
CREATE INDEX carton_links_for_design_idx ON carton_design_links(organization_id,design_id);

END
$carton_release$;
